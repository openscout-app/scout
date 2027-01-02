// Must stay the first import: materializes OPENSCOUT_INSTANCE before any module reads paths/ports.
import { openScoutCheckoutInstanceDefault, openScoutInstanceBootstrap } from "./instance-checkout-bootstrap.js";
import {
  actorDirectory,
  agentDirectory,
  endpointCandidates,
  endpointDirectory,
  isAgentOnActiveField,
  isEndpointOnActiveField,
  registryValues,
  trueMetadataActivityAt,
} from "./registry.js";
import type { ScoutAttribution } from "@openscout/protocol";
import { steerRecovery, steerRefusalText, type SteerRecovery } from "./broker-steer-recovery.js";
import { createSteerRecorder, forwardedSteerReceipt, SqliteSteerIdempotencyStore, type SteerOptions, type SteerReceipt, type SteerResult } from "./broker-steer.js";
import { LineageProjectionService } from "./lineage/index.js";
import { createHarnessLoginManager } from "./broker-harness-login.js";
import { agentThreadForkEndpoints, agentThreadReceipt, createThreadLocks } from "./broker-agent-threads.js";
import { brokerPrincipalAccess, PrincipalAccessError } from "./broker-principal-access.js";
import { createLoopbackAuthority } from "./loopback-proof.js";
import { eventsKeyFile, publishLoopbackKey } from "./loopback-key-file.js";
import { SessionShares } from "./session-hub/session-shares.js";
import { OperatorHubStore } from "./operator-hub.js";
import { BrokerResidency } from "./broker-residency.js";
import { sseDrainingBytes } from "./sse-wire.js";
import { ownedStdioProcessGroupCount, closeOwnedStdioProcessGroups } from "@openscout/agent-sessions/local";
import { darwinSleepClocks, LiveTurnWindow, createTurnCredentialIssuer, installTurnCredentialIssuer, verifyTurnCredential } from "./turn-credentials.js";
import { brokerAttributionRequiresOperator, brokerPersonActorIds, withMeshPeerKeyIds } from "./broker-attribution.js";
import { BrokerWorkRetryService } from "./broker-work-retry.js";
import { BrokerVercelBoardService } from "./vercel-board/service.js";
import { BoardStoreProviderService } from "./board-store/index.js";
import { ShareCustodyService } from "./share-store/index.js";
import {
  aggregateFleetProviderQuotas,
  EphemeralPresenceBus,
  SessionFollowupQueueService,
} from "./presence-fleet/index.js";
import type { MeshProviderQuotasPayload } from "./broker-provider-quota-read.js";
import { vercelBoardAgentRoute } from "./vercel-board/agent-route.js";
import { createVercelBoardRoomBridge, selectActiveVercelBoardLocalAgents } from "./vercel-board/room-bridge.js";
import { createBoardObserverAdapter, createObserverConfigReader, ObserverSupervisor } from "./observers/index.js";
import { RoomConveneService } from "./room-convene-service.js";
import { BrokerFallbackRunService } from "./broker-fallback-run-service.js";
import { HubCollectorService } from "./hub/collector.js";
import {
  CodexCloudPuller,
  findCodexCloudMirrorFiles,
  readCodexCloudSessionMeta,
  steerCodexCloudSession,
} from "./hub/codex-cloud.js";
import { isCloudProviderAvailable } from "./hub/cloud-environments.js";
import { externalCloudSteerRefusal } from "./cloud-agent-invocation.js";
import { CLOUD_STEER_APPROVAL_REQUIRED_CODE, CloudSteerApprovalStore } from "./cloud-steer-approvals.js";
import {
  findManagedAgentsMirrorFiles,
  ManagedAgentsPuller,
  readManagedAgentsSessionMeta,
  resolveManagedAgentsApiConfig,
  steerManagedAgentsSession,
} from "./hub/managed-agents.js";
import {
  CLOUD_AGENT_PROVIDERS,
  cloudProviderAcceptsHarness,
  isCloudHost,
  makeCodexCloudSessionEndpoint,
  resolveCloudProviderForHarness,
} from "./harness-adapter/runtime-descriptors.js";
import { BrokerShowStore } from "./broker-show-store.js";
import { BrokerPostStore } from "./broker-post-store.js";
import { BrokerDeskStore } from "./broker-desk-store.js";
import {
  WorkspaceSuggestionService,
  WorkspaceSuggestionStore,
  createCloudflareWorkersAiEngine,
  createVercelGatewayZdrEngine,
  workspaceSuggestionsDbPath,
  workspaceWatchConfigPath,
} from "./workspace-suggestions/index.js";
import { RoutineRunner } from "./routine-runner.js";
import { TrackerRunner } from "./tracker-runner.js";
import {
  AppleContainerSandboxProvider,
  createDaemonOciEgressSidecar,
  defaultSandboxLeaseDbPath,
  executeSandboxedTurn,
  HostSandboxProvider,
  loadDaemonSandboxSidecarSettings,
  loadHostWorkloadPolicy,
  loadSandboxProfiles,
  OciSandboxProvider,
  SandboxLeaseStore,
  SandboxManager,
} from "./sandbox/index.js";
import type { AgentNotificationView, DurableCheckbackMetadata, SandboxReceipt, TrustedPeerRecord } from "@openscout/protocol";
import type { PostAuthorNamer } from "./broker-posts-http.js";
import { queryFeedWorkFromSpine } from "./feed-work.js";
import { configuredOperatorActorIds } from "./conversations/legacy-ids.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import { shapeAttentionContext } from "@openscout/agent-sessions";
import { permissionDialogView } from "./agent-notification-builders.js";
import { conversationIdForSession } from "./session-conversation.js";
import { BrokerTaskReadyService, TaskReadyError, TaskReadyNotifier, prepareTaskReady, taskReadyEntered } from "./broker-task-ready.js";
import { BrokerTaskService } from "./broker-tasks.js";
import {
  ActiveTurnTracker,
  interruptEndpointTurn,
  isInterruptibleLocalEndpoint,
  resolveRemoteFlightExecutionNodeId,
  steerEndpointTurn,
  type BrokerTurnActuatorDeps,
  type TurnActuationResult,
  makeManagedAgentsSessionEndpoint,
  makeObservedSessionEndpoint,
} from "./broker-turn-actuator.js";
import { findLiveClaudeSession } from "./claude-session-records.js";
import { workerTurnReader } from "./harness-adapter/worker-turn.js";
import {
  SessionControlLedger,
  type SessionControlIntent,
  type SessionControlOperationRecord,
} from "./session-control-ledger.js";
import { syncControlSignalMarker } from "./session-control-hooks.js";
import { isSelfTargetedControl, type SessionControlAuthorityTier } from "./session-control-authority.js";
import { endpointMatchesTargetSession } from "./broker-endpoint-selection.js";
import {
  endpointMatchesTargetSessionAddress,
  sessionHostNodeIds,
} from "./runtime-session-address.js";
import {
  REPLY_POINTS_CAPABILITY,
  RUN_CONTRACT_SCHEMA, WATCH_SETUPS_CAPABILITY, WORK_COVERAGE_CAPABILITY,
  SCOUT_TASKS_CAPABILITY,
  SCOUT_COORDINATION_CAPABILITY,
  VERCEL_BOARD_ADAPTER_ID,
  flightSessionTrace,
  isValidCrewKey,
  normalizeCrewKey,
  parseScoutSessionHostAddress,
  scoutNodeMatchesSessionHost,
  type ControlEvent,
  type ScoutDeliverRequest,
} from "@openscout/protocol";
import { readAttachmentHostResponse } from "./attachment-host-response.js";
import { AttachmentBlobStore } from "./attachment-blob-store.js";
import { BrokerAttachmentService } from "./broker-attachment-service.js";
import { createOperatorAttachmentNotifier } from "./broker-operator-attachment-notifier.js";
import { AttachmentError } from "./attachment-contract.js";
import { markAttachmentReferences } from "./attachment-retention.js";
import { iterateMessageRecordsAsync, readMessageRecord } from "./broker-message-records.js";
import { BrokerDecisionCardService } from "./broker-decision-cards.js";
import { sessionActorAlias } from "./session-alias.js";
import { createTailscaleListenerGuard, isRuntimeLoopbackTcpSocket, type LocalListenerKind } from "./mesh-tailscale-listener-guard.js";
import { buildMeshProjectHint, resolveRemoteProjectRoot } from "./mesh-project-resolution.js";
import { executionForBrokerRuntimeProfile } from "./broker-runtime-profiles.js";
import { MeshFeedback } from "./mesh-feedback.js";
import { MeshBridgeManagement } from "./mesh-bridge-management.js";
import { meshDiagnostics } from "./mesh-diagnostics.js";
import { tailscaleStatusProbe } from "./system-probes/tailscale-status.js";
import { createMeshPing } from "./mesh-ping.js";
import { createMeshPeerRead } from "./mesh-peer-read.js";
import { createSignedNodeCardCache } from "./signed-node-card-cache.js";
import { DEFAULT_SUPERVISOR_DEADLINES, flightCompletion, nativeActorName, readAgentThreadPin, SCOUT_COMPLETION_CAPABILITY, threadArchivedAt } from "@openscout/protocol";
import { SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY, SCOUT_SESSION_INPUT_RECEIPTS_CAPABILITY, SCOUT_SESSION_SEARCH_CAPABILITY, readScoutNodeBuild, type PeerRejectionRecord, type ScoutNodeBuild } from "@openscout/protocol";
import type { WorkItemRecord } from "@openscout/protocol";
import { createScoutRuntime } from "@openscout/adapters";
import { MeshForwarder } from "@openscout/mesh";
import { createV2HttpMount } from "./v2-http-mount.js";
import { createV2MeshBridge, loadOrCreateV2MeshIdentity } from "./v2-mesh-bridge.js";
import { invokeLocalEndpointViaV2, isV2StructuredTransport } from "./v2-invocation-bridge.js";
import { deliverSessionInputViaV2 } from "./v2-session-input-bridge.js";
import { deliverInPlace, findCodexTranscript, probeInPlace, probeInPlaceConfirmed } from "./in-place/deliver.js";
import { NativePermissionRequests } from "./native-permission.js";
import { isolatedCodexPermissionMetadata } from "./permission-policy.js";
import { permissionRefusalAuditEntry, PermissionRefusalReporter } from "./permission-refusal-reporter.js";
import { drainPermissionRefusals } from "./permission-refusals.js";
import { readOnlySessionLaunch } from "./harness-adapter/read-only-session.js";
import { createSessionRadarRead } from "./broker-session-brief-read.js";
import type { ObservedSessionRadar } from "@openscout/protocol";
import {
  decideNativeToolSupervisor,
  decidePermissionSupervisor,
  permissionPromptCommand,
  permissionPromptTool,
  type PermissionSupervisorVerdict,
} from "./permission-supervisor.js";
import { appendContinuationAudit, continuationPolicyPath, DEFAULT_AUTO_APPLY_DELAY_MS, loadContinuationPolicy, type ContinuationAuditEntry, type ContinuationPolicyFile } from "./continuation/grants.js";
import { agentsForSession, chainMembers, findChainGrant, type ChainGrant, type ChainGrantMatch, type ChainView } from "./continuation/chain-grants.js";
import { PermissionClassifier } from "./continuation/permission-classifier.js";
import { FirstSeenPermissionTracker } from "./continuation/first-seen.js";
import { NO_PERMISSION_VERDICT, readContinuationAudit } from "./continuation/permission-log.js";
import { PermissionSignals, signalCallFor } from "./continuation/signals.js";
import { configureAcpPermissionSignals, hasLiveAcpWorker } from "./acp-agent-invocation.js";
import { permissionWaitPatch } from "./broker-blocked-reply.js";
import { consultLiveDeputy, deputyLedgerEntryForPermission, withSwarmDeputy } from "./broker-permission-deputy.js";
import { DeputyEvaluator } from "./deputy-evaluator.js";
import { DeputyLedger, deputyLedgerEntryForDefaultAction } from "./deputy-ledger.js";
import { invocationWorkId } from "./broker-failed-work.js";
import { BrokerPermissionService, findActivePermissionInvocation, type PermissionDecisionLog } from "./broker-permission-service.js";
import { configureManagedPermissionHandler, configureNativePermissionWaitChecker } from "./managed-permission.js";
import { requireProtectedAccessState, protectAccessDirectories, removeLocalAdminEnvironment } from "./mesh-access-startup.js";
import { inspectMeshAccessIngressPosture } from "./mesh-access-ingress-posture.js";
import { BrokerMcpEvents } from "./broker-mcp-events.js";
import { ensureOperatorAttributionKey, localAdminNonceClaim, readLocalAdminKey, preserveProtectedIngress, resolveOperatorAttributionKeyFile } from "./mesh-access-local-auth.js";
import { MeshAccessStore } from "./mesh-access-store.js";
import { IntegrationSlackEvents } from "./integration-slack-events.js";
import { IntegrationSlackDeliveryService } from "./integration-slack-delivery.js";
import { SlackWorkerSupervisor } from "./slack-worker-supervisor.js";
import { verifySlackWorkerCredentials } from "./slack-worker-process.js";
import { BrokerIntegrationSetupService } from "./broker-integration-setup.js";
import { GuestGrantStore } from "./guest-access.js";
import { BrokerExternalSessionService } from "./broker-external-session-service.js";
import { externalSessionConnections, devinSessionTransport } from "./external-session-transport.js";
import { startBrokerOtlpReceiver, type OtlpReceiverHandle } from "./otlp/broker-lifecycle.js";
import { TelemetrySessionsService, type TelemetryApprovalRecord } from "./telemetry-sessions-service.js";
import { adaptUpstreamSessionProvider, createDefaultUpstreamProviders } from "./upstream-session-providers.js";
import { directNetworkingEnabled } from "./open-scout-network.js";
import { configureOtlpTracingFromEnv } from "./trace-context.js";
import { scoutbotIsolationMetadata } from "./scoutbot-isolation.js";
import { createHash, randomUUID } from "node:crypto";
import { BrokerCommandAdmission, BrokerStorageMonitor } from "./broker-storage-pressure.js";
import { BrokerHealthResponder, brokerHealthSocketPath } from "./broker-health-responder.js";
import { BrokerStorageMaintenance, StorageChunkPace, StorageRetentionTelemetry, runBudgetedStorageSlices, runStorageSlices } from "./broker-storage-maintenance.js";
import {
  StateStorageBudgetController,
  describeStateStorageBudgetHealth,
  formatStorageBytes,
} from "./state-storage-budget.js";
import { rotateLogsInDirectory } from "./log-rotation.js";
import { AvailabilityTracker } from "./availability-log.js";
import { observeSlowRequest } from "./slow-log.js";
import { applyScoutStorageHygiene } from "./macos-storage-hygiene.js";
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";

import { applyWSSHandler } from "@trpc/server/adapters/ws";

import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

import { brokerRouter } from "./broker-trpc-router.js";
import { brokerOperatorSignalSchema } from "./broker-command-boundary-schemas.js";

import {
  agentOwnerId,
  type ActorIdentity,
  type AgentEndpoint,
  type AgentHarness,
  type ControlCommand,
  type ConversationDefinition,
  type DeliveryIntent,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type NodeDefinition,
  type QuestionRecord,
  type ScoutDispatchEnvelope,
  type ScoutDispatchRecord,
  type ScoutDispatchRequest,
  type ScoutOperatorSignal,
  AGENT_HARNESSES,
  scoutSessionHostForNode,
  mintChannelId,
  OPENSCOUT_COORDINATOR_AGENT_ID,
  SCOUT_DISPATCHER_AGENT_ID,
  rosterNumberText,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import {
  publishControlEvent,
  publishEphemeralControlEvent,
  replaceControlEventBacklog,
  setPresenceSnapshotSource,
  snapshotPresenceControlEvents,
} from "./broker-control-events.js";
import { BrokerPresenceService } from "./broker-presence-service.js";
import { BrokerDeliveryStore } from "./broker-delivery-store.js";
import type { BrokerJournalEntry } from "./broker-mutations.js";
import { BrokerDurableRecordStore } from "./broker-durable-record-store.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { BrokerStartupTrafficGate } from "./broker-startup-traffic-gate.js";
import { BrokerReadCursorStore } from "./broker-read-cursor-store.js";
import { BrokerWorkItemStore } from "./broker-work-item-store.js";
import { BrokerDeliveryRouter, type ExactSessionWakeInput } from "./broker-delivery-routing.js";
import { BrokerDeliveryAcceptanceService } from "./broker-delivery-acceptance-service.js";
import { BrokerDeliveryHttpService } from "./broker-delivery-http-service.js";
import { BrokerDurableActionHttpService } from "./broker-durable-action-http-service.js";
import { ManualReviewOccurrenceService } from "./manual-review-occurrences.js";
import { ManualReviewDispatchService } from "./manual-review-dispatch.js";
import { manualReviewOccurrenceOf } from "@openscout/protocol";
import { ManualReviewBoardTickets } from "./manual-review-board-ticket.js";
import { ManualReviewBoardService } from "./manual-review-board.js";
import { ManualReviewBoardRoutineStore } from "./manual-review-board-routines.js";
import { BrokerFlightLifecycleService, transcriptActivity } from "./broker-flight-lifecycle-service.js";
import { bootstrapSecretRedaction } from "./secret-redaction-bootstrap.js";
import { applyRoleLifecycleForTerminalFlight } from "./role-lifecycle.js";
import { RolePassService } from "./role-pass-service.js";
import { BrokerRepoTailService } from "./broker-repo-tail-service.js";
import { BrokerRendezvousService } from "./broker-rendezvous-service.js";
import { BrokerOperatorAttentionService } from "./broker-operator-attention-service.js";
import { BrokerLocalAgentSyncService } from "./broker-local-agent-sync-service.js";
import { createRelayAgentRegistrySignatureReader } from "./relay-agent-registry-signature.js";
import { relayEndpointsTakingObservation, relayObservationCandidates } from "./relay-endpoint-session-observation.js";
import {
  DEFAULT_FIELD_INACTIVITY_SWEEP_INTERVAL_MS,
  FieldInactivityReaper,
} from "./broker-field-inactivity-reaper.js";
import {
  activeFlightForAgent,
  DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS,
  canResumeOneOffTmuxWorker,
  isOneOffReaperEndpoint,
  lastAgentFlightActivity,
} from "./broker-cardless-session-reaper.js";
import { DEFAULT_MAX_IDLE_WORKERS, idleStdioWorkers } from "./broker-stdio-session-reaper.js";
import {
  applyRegistryRetentionPlan,
  createRegistryRetentionEvaluator,
  DEFAULT_STALE_REGISTRATION_RETENTION_MS,
  registryRetentionPlan,
} from "./broker-registry-retention.js";
import {
  resolveArchiveDays,
  resolveRetentionDays,
  resolveSpineLogRetentionDays,
  retentionCutoff,
} from "./retention-clock.js";
import {
  resolveAgentLabel,
  type BrokerRouteTargetInput,
} from "./scout-dispatcher.js";
import { assertNoReservedStoredAgentNames } from "./reserved-agent-audit.js";
import { buildCollaborationInvocation } from "./collaboration-invocations.js";
import { lifecycleInactivityMs, lifecycleReviewStaleMs, resolveRuntimeLifecycleConfig } from "./runtime-lifecycle.js";
import { loadUserConfig, resolveOperatorName } from "./user-config.js";
import {
  resolveIrohMeshEntrypointFromEnv,
  startIrohBridgeServeFromEnv,
  type IrohBridgeService,
} from "./iroh-bridge.js";
import { createPeerDeliveryWorker, type PeerDeliveryWorker } from "./peer-delivery.js";
import {
  areHarnessBinariesAvailable,
  ensureLocalSessionEndpointOnline,
  ensureLocalAgentBindingOnline,
  isLocalAgentEndpointAlive,
  isLocalAgentEndpointAliveAsync,
  isLocalAgentSessionAlive,
  isLocalAgentSessionAliveAsync,
  invokeLocalAgentEndpoint,
  idleLocalStdioWorker,
  listRelayAgentTmuxSessionOwners,
  listScoutLaunchedTmuxActivity,
  observeLocalAgentEndpointSession,
  loadRegisteredLocalAgentBindings,
  markRelayAgentOverridesInactive,
  pruneDormantRelayAgentOverrides,
  pruneOneTimeLocalAgentCards,
  reattachTmuxPermission,
  shutdownLocalSessionEndpoint,
  shouldDisableGeneratedCodexEndpoint,
  sleepLocalAgentSession,
  codexEndpointResumeThreadId,
  readLocalAgentThreading,
  setLocalAgentThreading,
} from "./local-agents.js";
import {
  DEFAULT_RELAY_AGENT_SESSION_IDLE_TTL_MS,
  RelayAgentSessionReaper,
} from "./broker-relay-agent-reaper.js";
import { reconcileRelayAgentProcessLeases } from "./relay-agent-process-leases.js";
import { countWorkingLocalAgents, HostKeepAwake, hostKeepAwakeEnabled, hostKeepAwakeGraceMs } from "./host-keep-awake.js";
import { touchBrokerRuntimeHeartbeat } from "./relay-agent-watchdog.js";
import { tmuxSessionsProbe } from "./system-probes/index.js";
import {
  ensurePairingSessionForCodexThread,
  findPairingSession,
  getPairingSessionSnapshot,
  invokePairingSessionEndpoint,
  listPairingSessions,
  listPairingSessionSnapshots,
  decidePairingApproval,
} from "./pairing-session-agents.js";
import {
  createMeshApprovalShare,
  createMeshApprovalWatch,
  meshApprovalsConfigPath,
  readMeshApprovalsConfig,
  writeMeshApprovalsConfig,
} from "./mesh-approvals.js";
import { normalizeCodexAppServerLaunchArgs } from "./codex-app-server.js";
import { readHarnessAccounts } from "./harness-accounts.js";
import { describeDependencyLinkReport, describeRuntimeFault, inspectDependencyLinks, lastDependencyLinkReport, recordDependencyLinkReport, runtimeCheckoutRoot } from "./dependency-links.js";
import { createFileStreamHandler } from "./broker-file-stream.js";
import { isLocalSharedConversation } from "./spine/peer-changes.js";
import { tailMemoryStats } from "./tail/service.js";
import { macHostLaunchAdmission, readMacHostPressure } from "./host-launch-admission.js";
import { withDrainReadiness } from "./broker-operator-http-routes.js";
import { installMemorySnapshot, MemoryTrim } from "./memory-snapshot.js";
import { ThreadEventPlane } from "./thread-events.js";
import { invokeA2AHttpEndpoint } from "./a2a-http-endpoint.js";
import { BrokerWorkHandoffService } from "./broker-work-handoff.js";
import { BrokerWorkLifecycleService, WorkLifecycleRegistry, placeRuntimeChange, workLifecycleDirectory } from "./broker-work-lifecycles.js";
import { BrokerWorkSweepService } from "./broker-work-sweeps.js";
import {
  BrokerWorkOrchestrator,
  createDaemonWorkFlightCanceller,
  createGitBakeoffWorktreePreparer,
} from "./broker-work-orchestrator.js";
import { DesignSweepCoordinator } from "./vercel-board/design-sweep.js";
import { WorkRunStore } from "./work-evidence.js";
import { loadCrewState, resolveCrewRoleForAsk } from "./crew.js";
import { loadHarnessCatalogSnapshot } from "./harness-catalog.js";
import { BrokerDerivedRecordService } from "./broker-derived-records.js";
import { BrokerBoardService } from "./broker-boards.js";
import { ensureOpenScoutCleanSlateSync, resolveOpenScoutSupportPaths, controlPlaneArchiveDirectory } from "./support-paths.js";
import { expandHomePath } from "./tool-resolution.js";
import {
  requestScoutBrokerJson,
  registerActiveScoutBrokerService,
  unregisterActiveScoutBrokerService,
} from "./broker-api.js";
import { transcriptBudgetUsage } from "./budget-observations.js";
import { createBrokerCoreService } from "./broker-core-service.js";
import {
  buildLocalBrokerControlUrl,
  DEFAULT_BROKER_PORT,
  isLoopbackHost,
  resolveBrokerServiceConfig,
  resolveAdvertiseScope,
  resolveBrokerHost,
  resolveBrokerUrl,
} from "./broker-process-manager.js";
import {
  resolveMeshRendezvousPublishConfig,
  startMeshRendezvousPublisher,
  type MeshRendezvousPublisher,
} from "./mesh-rendezvous.js";
import { clearGitBranchCache, readRelayAgentOverrides, resolveRuntimeScoutCliInvocation, writeRelayAgentOverrides } from "./setup.js";
import { HarnessHooks, resolveClaudeSettingsPath } from "./harness-hooks.js";
import { LIFECYCLE_HOOK_WRAPPER, LifecycleHooks } from "./lifecycle/install.js";
import { lifecycleObservation } from "./broker-session-lifecycle-events.js";
import { onLifecycle, observeLifecycle } from "./lifecycle/index.js";
import { resolveRawLifecycle } from "./lifecycle/raw.js";
import { replayLifecycleSpool } from "./lifecycle/spool.js";
import { recordScoutFlight } from "./lifecycle/scout-flights.js";
import { broadcastApnsAlertToActiveMobileDevices } from "./mobile-push.js";
import { describeTaskCallbackRun, runTaskCallback } from "./task-callback.js";
import {
  getHarnessTopologySnapshot,
  nudgeHarnessTopologyScan,
} from "./harness-topology/index.js";
import {
  getCachedTailDiscovery,
  getTailDiscovery,
  readRecentLiveEvents,
  readRecentTranscriptEvents,
  readTailSessionUsage,
} from "./tail/index.js";
import {
  getRepoWatchSnapshot,
  repoWatchHintsFromBrokerSnapshot,
  repoWatchHintsFromTailDiscovery,
} from "./repo-watch/index.js";
import { SqliteWalCheckpointer } from "./sqlite-wal-checkpointer.js";
import { readTailscaleSelfWebHostsSync } from "./tailscale.js";
import {
  resolveConfiguredScoutWebHostname,
  resolveScoutWebNamedHostname,
} from "./local-config.js";
import { BrokerWebControlService } from "./broker-web-control-service.js";
import { BrokerScoutbotService, SCOUTBOT_PROCESS_ENV } from "./broker-scoutbot-service.js";
import type { BrokerJetStreamService } from "./jetstream/service.js";
import { BrokerA2AService } from "./broker-a2a-service.js";
import { createCachedA2AExposureReader } from "./a2a-exposure-store.js";
import { inspectAgentA2APostureCapabilities, resolveA2APostureExecution } from "./broker-a2a-posture.js";
import { createBrokerA2ADeliveryWorker, type BrokerA2ADeliveryWorker } from "./broker-a2a-delivery-worker.js";
import { createBrokerA2AApprovalStore } from "./broker-a2a-approvals.js";
import { meshBridgeCredentialSource } from "./mesh-bridge-credential.js";
import { BrokerCapabilityMatrixService } from "./broker-capability-matrix-service.js";
import {
  BrokerRuntimeCatalogService,
  resolveRuntimeCatalogRefreshMs,
} from "./broker-runtime-catalog-service.js";
import { isGeneratedLocalAgentMetadata } from "./broker-managed-session-helpers.js";
import { BrokerManagedSessionService } from "./broker-managed-session-service.js";
import { BrokerManagedSessionHttpService } from "./broker-managed-session-http-service.js";
import { BrokerLocalEndpointResolver } from "./broker-local-endpoint-resolver.js";
import { BrokerLocalInvocationService } from "./broker-local-invocation-service.js";
import { BrokerTerminalReportDeliveryService, prepareTerminalReport, matchesPendingTerminalReport } from "./broker-terminal-report-delivery-service.js";
import { BrokerInvocationResultDeliveryService, matchesPendingInvocationResultReply } from "./broker-invocation-result-delivery-service.js";
import {
  buildCardlessSessionEndpoint,
  cardlessSessionDisplayName,
  registerCardlessSession,
  resolveCardlessSessionSpawnTarget,
} from "./broker-cardless-session.js";
import {
  collectOccupiedDefinitionIdsFromBrokerSnapshot,
  resolveProjectProvisionalAgentName,
} from "./provisional-agent-names.js";
import { locateHarnessSession } from "./session-locator.js";
import { findHarnessEntry } from "./harness-catalog.js";
import { BrokerControlStreamService } from "./broker-control-stream-service.js";
import { json } from "./broker-http-helpers.js";
import { targetSkills } from "./broker-skills.js";
import { createHostInventoryReader } from "./host-inventory/reader.js";
import { handleSpineNodeRequest } from "./spine/http.js";
import { CoordinationReads } from "./coordination/http.js";
import { CHANNEL_INVITE_COMMAND_KINDS, createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import { createSpineDaemonBridge } from "./spine/daemon-bridge.js";
import { SpinePeerMirror } from "./spine/peer-mirror.js";
import { SpineRequestLedger } from "./spine/request-ledger.js";
import { createMeshPeerLinks } from "./mesh-peer-link.js";
import { assertSafeJournalPath } from "./spine/path-safety.js";
import { BrokerRequestReceipts, ProvenRequestFailure, RetryablePreEffectFailure } from "./broker-request-receipts.js";
import { resolveSessionWorkspace } from "./agent-workspace.js";
import { resolveWorktreeRetirementSettings, WorktreeRetirementService } from "./agent-workspace-retirement.js";
import { WorktreeInventoryService } from "./worktree-inventory.js";
import { BrokerMachineService } from "./broker-machine-service.js";
import {
  closeServer,
  createUnixSocketRebindGuard,
  isAddressInUse,
  listenTcp,
  listenUnixSocket,
} from "./broker-server-lifecycle.js";
import { BrokerMeshBundleService } from "./broker-mesh-bundle-service.js";
import {
  BrokerMeshForwardingService,
  isReachableMeshNode,
  postMeshPeerJson,
} from "./broker-mesh-forwarding-service.js";
import {
  resolveMeshHost,
  meshHostDispatchPeers,
  suggestHostForProjectPath,
  startSessionOnPeers,
  wakeLocalHarnessSession,
  wakeSessionOnPeers,
  type LocalSessionWakeResult,
  type MeshProjectSessionStartInput,
} from "./broker-session-wake.js";
import { forwardSessionAddressLookup, resolveSessionAddressForPeer } from "./broker-session-address-forward.js";
import { BrokerMeshDiscoveryService } from "./broker-mesh-discovery-service.js";
import { BrokerMeshHttpService } from "./broker-mesh-http-service.js";
import { fetchPeerAgents } from "./mesh-forwarding.js";
import { BrokerConversationService } from "./broker-conversation-service.js";
import { BrokerMessageService } from "./broker-message-service.js";
import { BrokerReplyCompletionRecovery } from "./broker-reply-completion-recovery.js";
import { BrokerInvocationDispatchService } from "./broker-invocation-dispatch-service.js";
import { BrokerCommandService } from "./broker-command-service.js";
import { BrokerChannelInviteService } from "./broker-channel-invite-service.js";
import { BrokerDispatchRecoveryService, deferredDispatchCheckedAt, supersedingFlight } from "./broker-dispatch-recovery-service.js";
import { registrySubstanceKey } from "./registry-liveness.js";
import {
  brokerActorDisplayName as resolveBrokerActorDisplayName,
  brokerRouteKind,
  brokerTargetLabel,
  brokerTargetProjectRoot,
  buildBrokerReturnAddressForActor,
  findDirectConversation,
  isLocalScoutProductTarget,
  isOperatorDeliveryTarget,
  isFinalReplyForInvocation,
  messageRefCandidateForRouteTarget,
  messageVisibilityForConversation,
  metadataStringValue,
  resolveBrokerMessageRefAsync,
  scoutbotReplyProvenanceMetadata,
  titleCaseName,
} from "./broker-conversation-helpers.js";
import {
  applyInvocationStatusPatch,
  isReconciledStaleFlightActivityItem,
  isTerminalFlightState,
  isWorkingFlightState,
  staleLocalEndpointReason,
  type InvocationStatusPatch,
} from "./broker-local-invocation-helpers.js";
import {
  homeEndpointForAgent,
  isInactiveLocalAgent,
} from "./broker-endpoint-selection.js";
import { readMeshNodeState } from "./mesh-node-state.js";
import { HostMachineReader, hostProjectRoots } from "./host-machine-state.js";
import { createHostMachineDispatch } from "./host-machine-dispatch.js";
import { loadScoutNodeBuild } from "./node-build.js";
import { describePeerErrorBody, readPeerErrorText } from "./peer-rejection.js";
import { searchLocalSessionKnowledge } from "./knowledge/session-search.js";
import { BrokerHomeService } from "./broker-home-service.js";
import { isDirectLocalAgentTransport } from "./local-agent-transports.js";
import { BrokerUnavailableTargetService, localEndpointCanReceive, localEndpointSupportsQueue } from "./broker-unavailable-target-service.js";
import { BrokerRouteAliasStore } from "./broker-route-alias-store.js";
import { SessionNameService, SessionNameStore } from "./session-names.js";
import { BrokerRouteAliasError, BrokerRouteAliasService } from "./broker-route-alias-service.js";
import { AgentRosterService } from "./agent-roster-service.js";
import { AgentRosterStore } from "./agent-roster-store.js";
import { LazyControlPlaneStore } from "./lazy-control-plane-store.js";
import {
  type SignedNodeCard,
  ensureNodeIdentityPqSigning,
  inspectNodeIdentityStatus,
  nodeFingerprint,
  nodeKeyId,
  resolveStableLocalNodeId,
} from "./node-identity.js";
import {
  createWorkloadSigningJwksReader,
} from "./workload-grant.js";
import {
  createMeshBindController,
  findMeshTlsBindAddresses,
  readPersistedAdvertiseScope,
  type MeshBindController,
  type MeshBindState,
} from "./mesh-bind-controller.js";
import {
  PEER_AUTH_MAX_SKEW_MS,
  PeerNonceCache,
  trustedPeerPqSigningKey,
} from "./mesh-peer-auth.js";
import { postQuantumStatus } from "./post-quantum-policy.js";
import { MemoryRadarService } from "./memory/radar-service.js";
import { httpMeshUrlsForNode } from "./mesh-dial-order.js";
import { createMeshPeerFetch, holdStaleMeshPeers, isMeshPeerTrustError, meshKeyHeldNotice, trustedMeshPeersForBrokerUrl } from "./mesh-peer-client.js";
import {
  TrustEndpointRateLimiter,
  TrustEnrollmentService,
} from "./mesh-trust-enrollment.js";
import {
  createMeshIngressGate,
  resolveMeshGateMode,
} from "./mesh-ingress-gate.js";
import { LEGACY_RETENTION_TABLES, SQLiteControlPlaneStore, spineWorkReferencesActor } from "./sqlite-store.js";
import {
  spineHasActorReference,
  spineHasAgentReference,
  spineReferencedActorIds,
  spineReferencedAgentIds,
  spineReferencedAttachmentHashes,
} from "./spine-cleanup-guards.js";
import { AUX_PAYLOAD_MAX_BATCH, AUX_PAYLOAD_TARGETS } from "./aux-payload-compaction.js";
import { AUX_REGISTRY_MAX_BATCH, AUX_REGISTRY_TABLES } from "./aux-registry-retention.js";
import { SPINE_BODY_COMPACTION_MAX_BATCH } from "./spine/body-compaction.js";
import { SPINE_LOG_KEY_MAX_BATCH } from "./spine/log-keys.js";
import { SPINE_RECEIPT_COMPACTION_MAX_BATCH } from "./spine/receipt-compaction.js";
import { SPINE_DELIVERY_RETENTION_DEFAULT_BATCH, SPINE_LOG_RETENTION_DEFAULT_BATCH } from "./spine/writer.js";
import { loadOpenScoutRuntimeBuildIdentity } from "./build-info.js";
import {
  describeOpenScoutInstance,
  enforceOpenScoutInstanceIsolation,
  openScoutInstanceMeshRefusal,
} from "./instance.js";

const PROCESS_NAME = "scout-broker";

process.title = PROCESS_NAME;

function createRuntimeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function resolveControlPlaneHome(): string {
  // Instance-aware: an unset OPENSCOUT_CONTROL_HOME resolves to the current
  // OPENSCOUT_INSTANCE's control plane, never a hard-coded prod path.
  return resolveOpenScoutSupportPaths().controlHome;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const controlHome = resolveControlPlaneHome();
const dbPath = join(controlHome, "control-plane.sqlite");
const spineDbPath = join(controlHome, "spine.sqlite");
const journalPath = join(controlHome, "broker-journal.jsonl");
/** Free space kept for durable writes; 256 MB unless `OPENSCOUT_STORAGE_MIN_FREE_MB` says otherwise. */
function configuredStorageReserveBytes(value: string | undefined): number | undefined {
  const megabytes = Number(value?.trim());
  return value?.trim() && Number.isFinite(megabytes) && megabytes >= 0 ? megabytes * 1024 * 1024 : undefined;
}
const storageMonitor = new BrokerStorageMonitor(controlHome, {
  spine: { path: spineDbPath, warningBytes: 1024 * 1024 * 1024 },
  spineWal: { path: `${spineDbPath}-wal`, warningBytes: 128 * 1024 * 1024 },
  database: { path: dbPath, warningBytes: 512 * 1024 * 1024 },
  databaseWal: { path: `${dbPath}-wal`, warningBytes: 128 * 1024 * 1024 },
}, { minimumFreeDiskBytes: configuredStorageReserveBytes(process.env.OPENSCOUT_STORAGE_MIN_FREE_MB) });
const commandAdmission = new BrokerCommandAdmission({ pressure: () => storageMonitor.admissionPressure() });
const port = Number.parseInt(
  process.env.OPENSCOUT_BROKER_PORT?.trim() || String(openScoutInstanceBootstrap.layout.ports.broker),
  10,
);
const supportDirectory = resolveOpenScoutSupportPaths().supportDirectory;
const hostMachine = new HostMachineReader({
  runtimeDirectory: resolveOpenScoutSupportPaths().runtimeDirectory,
  projectRoots: () => hostProjectRoots(runtime.peek(), nodeId),
});
const stateStorageBudget = new StateStorageBudgetController(
  {
    supportDirectory,
    controlHome,
    logsDirectory: resolveOpenScoutSupportPaths().logsDirectory,
    runtimeDirectory: resolveOpenScoutSupportPaths().runtimeDirectory,
  },
  {
    activeInstanceName: openScoutInstanceBootstrap.layout.name,
    readStaleAgentCount: () => {
      try {
        let stale = 0;
        for (const agent of registryValues(runtime.peek().agents)) {
          if (agent.metadata && (agent.metadata as Record<string, unknown>).staleLocalRegistration === true) {
            stale += 1;
          }
        }
        return stale;
      } catch {
        return null;
      }
    },
  },
);
// §11.5: persisted bind posture wins over env so reboot restores announce.
const bootAdvertiseScope = resolveAdvertiseScope(
  process.env,
  () => readPersistedAdvertiseScope(supportDirectory),
);
// §11.3: plaintext always on loopback; non-loopback TLS is owned by the bind controller.
const host = resolveBrokerHost(bootAdvertiseScope);
let advertiseScope = bootAdvertiseScope;
let brokerUrl = resolveBrokerUrl(host, port, advertiseScope);
const brokerControlUrl = buildLocalBrokerControlUrl(host, port);
const meshId = process.env.OPENSCOUT_MESH_ID ?? "openscout";
const nodeName = process.env.OPENSCOUT_NODE_NAME ?? hostname();
const tailnetName = process.env.TAILSCALE_TAILNET ?? undefined;
const brokerSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH
  ?? resolveBrokerServiceConfig().brokerSocketPath;
// The peer advertisement belongs to the broker. Give its children the local
// control origin and exact socket so they never have to discover their own IP.
process.env.OPENSCOUT_BROKER_INTERNAL_URL = brokerControlUrl;
process.env.OPENSCOUT_BROKER_SOCKET_PATH = brokerSocketPath;
// Health is a cache read on its own thread: runtime work never delays it.
const healthResponder = new BrokerHealthResponder({
  socketPath: brokerHealthSocketPath(brokerSocketPath),
  readStartup: () => startupTrafficGate.snapshot(),
  log: (message) => console.warn(`[openscout-runtime] ${message}`),
});
// scoutd watches the runtime's memory; when it asks, the runtime says what it holds.
installMemorySnapshot({ role: "scout-broker", probes: {
  tail: () => tailMemoryStats(),
  registry: () => knownInvocations.stats(),
  ownership: () => ({
    stdioGroups: ownedStdioProcessGroupCount(), sseClients: controlStreams.clientCount,
    sseQueuedBytes: controlStreams.queuedBytes + sseDrainingBytes(), pendingWrites: durableStore.pendingWrites,
    pendingDispatches: invocationDispatchService.pendingCount, activeTasks: activeInvocationTasks.size,
    pendingPeerDeliveries: peerDelivery.pendingCount, pendingTerminalReports: terminalReportDeliveryService.pendingCount,
  }),
  lastTrim: () => memoryTrim.last ?? null,
} });
let nodeId = process.env.OPENSCOUT_NODE_ID?.trim() ?? "";
// Declared early: role passes open it from the event path during startup.
let rolesControlPlaneDb: import("bun:sqlite").Database | null = null;
const tailnetWebHosts = readTailscaleSelfWebHostsSync();
// The named web doorway this node answers for — same resolution the local edge
// and the web server use for `advertisedHost`. Peers read it to open this
// node's Scout by name (the local edge proxies `<webHost>` to a live route).
const localWebHost = process.env.OPENSCOUT_WEB_ADVERTISED_HOST?.trim()
  || (process.env.OPENSCOUT_WEB_LOCAL_NAME?.trim()
    ? resolveScoutWebNamedHostname(process.env.OPENSCOUT_WEB_LOCAL_NAME)
    : resolveConfiguredScoutWebHostname());
const nodeLocalProductAgentIds = new Set([
  SCOUT_DISPATCHER_AGENT_ID,
  OPENSCOUT_COORDINATOR_AGENT_ID,
  "scoutbot",
]);
const seedUrls = (process.env.OPENSCOUT_MESH_SEEDS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const webStartTrustedHosts = new Set(
  [
    ...(process.env.OPENSCOUT_WEB_TRUSTED_HOSTS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    ...tailnetWebHosts,
  ].map((value) => value.replace(/\.$/, "").toLowerCase()),
);
const configuredCoreAgentIds = (process.env.OPENSCOUT_CORE_AGENTS ?? "")
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);
const discoveryIntervalMs = Number.parseInt(process.env.OPENSCOUT_MESH_DISCOVERY_INTERVAL_MS ?? "60000", 10);
const parentPid = Number.parseInt(process.env.OPENSCOUT_PARENT_PID ?? "0", 10);
const localAgentSyncIntervalMs = Number.parseInt(process.env.OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS ?? "30000", 10);
const registryRetentionSweepIntervalMs = Number.parseInt(
  process.env.OPENSCOUT_CARDLESS_SESSION_SWEEP_INTERVAL_MS ?? "300000",
  10,
);
const cardlessSessionIdleTtlMs = Number.parseInt(
  process.env.OPENSCOUT_IDLE_SESSION_TTL_MS ?? process.env.OPENSCOUT_CARDLESS_SESSION_IDLE_TTL_MS ?? String(DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS),
  10,
);
const relayAgentSweepIntervalMs = Number.parseInt(
  process.env.OPENSCOUT_RELAY_AGENT_SWEEP_INTERVAL_MS ?? "300000",
  10,
);
const relayAgentIdleTtlMs = Number.parseInt(
  process.env.OPENSCOUT_RELAY_IDLE_TTL_MS ?? process.env.OPENSCOUT_RELAY_AGENT_IDLE_TTL_MS ?? String(DEFAULT_RELAY_AGENT_SESSION_IDLE_TTL_MS),
  10,
);
// Registry retention reaps rotation-old unreferenced registrations. The day
// clock (OPENSCOUT_RETENTION_DAYS, default 7 days before today) is the one
// clock; OPENSCOUT_REGISTRY_RETENTION_MS remains only as an explicit rolling
// override — 0 disables the sweep entirely, any positive value is clamped to
// a one-hour floor.
const retentionDays = resolveRetentionDays(process.env);
const spineLogRetentionDays = resolveSpineLogRetentionDays(process.env);
const archiveDays = resolveArchiveDays(process.env);
const registryRetentionOverrideMs = (() => {
  const raw = process.env.OPENSCOUT_REGISTRY_RETENTION_MS;
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (parsed === 0) return 0;
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.max(60 * 60_000, parsed);
})();
// Superseded local registrations (staleLocalRegistration) age out sooner than
// the week clock: one day by default, OPENSCOUT_STALE_REGISTRATION_RETENTION_MS
// to change it (one-hour floor), 0 to keep them on the week clock.
const staleRegistrationRetentionMs = (() => {
  const raw = process.env.OPENSCOUT_STALE_REGISTRATION_RETENTION_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_STALE_REGISTRATION_RETENTION_MS;
  const parsed = Number.parseInt(raw, 10);
  if (parsed === 0) return undefined;
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_STALE_REGISTRATION_RETENTION_MS;
  return Math.max(60 * 60_000, parsed);
})();
if (registryRetentionOverrideMs !== undefined) {
  console.log(`[openscout-runtime] OPENSCOUT_REGISTRY_RETENTION_MS=${registryRetentionOverrideMs} overrides the day-based retention clock (OPENSCOUT_RETENTION_DAYS=${retentionDays})`);
}
const runtimeHeartbeatIntervalMs = 30_000;
const repoWatchServeCacheTtlMs = Number.parseInt(process.env.OPENSCOUT_REPO_WATCH_CACHE_TTL_MS ?? "1200000", 10);
const tailRecentServeCacheTtlMs = Number.parseInt(process.env.OPENSCOUT_TAIL_RECENT_SERVE_CACHE_TTL_MS ?? "4000", 10);
const repoWatchRehydrateAfterMs = Number.parseInt(process.env.OPENSCOUT_REPO_WATCH_REHYDRATE_AFTER_MS ?? "30000", 10);
const startupBoundaryTestDelayMs = Number.parseInt(
  process.env.OPENSCOUT_TEST_STARTUP_BOUNDARY_DELAY_MS ?? "0",
  10,
);
// Mesh trust cone rollout (docs/proposals/mesh-trust-cone.md §10): the ingress
// gate verifies everything but only warns until OPENSCOUT_MESH_GATE=enforce.
const meshGateMode = resolveMeshGateMode(process.env);
// Instance isolation (OPENSCOUT_INSTANCE): a non-prod instance must never bind
// prod's ports or write prod's directories. Checked before any state is touched.
enforceOpenScoutInstanceIsolation("the broker", {
  extraPorts: [{ label: "broker port", port }],
  extraPaths: [
    { label: "control home", value: controlHome },
    { label: "support directory", value: supportDirectory },
    { label: "broker socket", value: brokerSocketPath },
  ],
});
console.log(
  `[openscout-runtime] instance ${describeOpenScoutInstance(openScoutInstanceBootstrap.layout)}`
    + (openScoutCheckoutInstanceDefault ? " (source-checkout default; set OPENSCOUT_INSTANCE=prod to override)" : ""),
);
const meshInstanceRefusal = openScoutInstanceMeshRefusal();
if (meshInstanceRefusal) {
  console.log(`[openscout-runtime] mesh off: ${meshInstanceRefusal}`);
}
const localAdminKey = readLocalAdminKey(process.env.OPENSCOUT_LOCAL_ADMIN_KEY_FILE);
// The key file scout-web signs operator requests with. Protected ingress
// (local admin key) keeps its own credentials, so it hands web nothing here.
let operatorAttributionKeyFile: string | undefined;
let attributionKey = localAdminKey;
if (!localAdminKey) {
  // Create the operator attribution key on first start so the operator's own
  // surfaces sign without a manual step. Only this key: the local admin key
  // (protected ingress) is never created here, and an explicit key file wins.
  if (!process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE?.trim()) {
    try {
      const ensured = ensureOperatorAttributionKey(supportDirectory);
      if (ensured.created) console.log("[openscout-runtime] operator attribution key created");
    } catch (error) {
      console.warn(`[openscout-runtime] operator attribution key not created: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const resolved = resolveOperatorAttributionKeyFile(process.env, supportDirectory);
  if (resolved) {
    try {
      attributionKey = readLocalAdminKey(resolved.file);
      operatorAttributionKeyFile = attributionKey ? resolved.file : undefined;
    } catch (error) {
      if (resolved.explicit) throw error;
      console.warn(`[openscout-runtime] operator attribution off: ${resolved.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
delete process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE;
removeLocalAdminEnvironment(process.env);
requireProtectedAccessState(dbPath, Boolean(localAdminKey));
if (localAdminKey) { process.umask(0o077); protectAccessDirectories(controlHome, supportDirectory, dbPath); }
preserveProtectedIngress(resolveOpenScoutSupportPaths().supportDirectory, localAdminKey);

ensureOpenScoutCleanSlateSync();
const existingBroker = await probeExistingBroker();
const expectedNodeId = process.env.OPENSCOUT_NODE_ID?.trim();
if (existingBroker && !openScoutInstanceBootstrap.layout.isProd && expectedNodeId && existingBroker.nodeId !== expectedNodeId) {
  // Another broker (another instance, or prod) answers on this instance's
  // port: never mistake it for ourselves.
  console.error(
    `[openscout-runtime] refusing to start instance "${openScoutInstanceBootstrap.layout.name}": `
      + `${brokerUrl} is already served by node ${existingBroker.nodeId}, not ${expectedNodeId}. `
      + "Another OpenScout instance holds this port block; set OPENSCOUT_INSTANCE_PORT_BASE "
      + "or stop the other instance.",
  );
  process.exit(1);
}
if (existingBroker) {
  console.log(`[openscout-runtime] broker already running on ${existingBroker.brokerUrl}`);
  console.log(`[openscout-runtime] node ${existingBroker.nodeId} in mesh ${existingBroker.meshId ?? "unknown"}`);
  process.exit(0);
}

// Persist the default qualifier once. macOS may append a changing numeric
// suffix to os.hostname() after mDNS collisions; routing authority and agent
// ids must survive that display-hostname drift.
nodeId = resolveStableLocalNodeId({
  configuredNodeId: process.env.OPENSCOUT_NODE_ID,
  nodeName,
  meshId,
  supportDirectory,
});

const availabilityLog = new AvailabilityTracker({ source: "broker", env: process.env });
availabilityLog.transition("broker", "starting", "startup", {
  pid: process.pid,
  detail: `broker starting on 127.0.0.1:${port}`,
});

const sqliteDisabled = process.env.OPENSCOUT_DISABLE_SQLITE === "1";
if (!sqliteDisabled) {
  await mkdir(dirname(dbPath), { recursive: true });
}
const sharedControlPlaneStore = sqliteDisabled
  ? null
  : new LazyControlPlaneStore(() => new SQLiteControlPlaneStore(dbPath, { auxOnly: true }));
assertSafeJournalPath(journalPath);
if (existsSync(journalPath)) {
  availabilityLog.transition("legacy_migration", "migrating", "legacy_migration_started", {
    pid: process.pid,
    detail: "migrating legacy broker journal into spine",
  });
}
const spineBridge = await createSpineDaemonBridge({
  controlHome,
  journalPath,
  nodeId,
  auxStore: sharedControlPlaneStore?.get() ?? null,
  env: process.env,
  log: (message) => console.log(message),
});
if (spineBridge.migration.migrated) {
  availabilityLog.transition("legacy_migration", "available", "legacy_migration_ok", {
    pid: process.pid,
    detail: `migrated ${spineBridge.migration.entriesDecoded} entries (${spineBridge.migration.auxEntriesApplied} aux) in ${spineBridge.migration.durationMs}ms`,
  });
} else if (spineBridge.migration.status === "failed") {
  availabilityLog.transition("legacy_migration", "degraded", "legacy_migration_failed", {
    pid: process.pid,
    force: true,
    detail: spineBridge.migration.error ?? "legacy journal migration failed",
  });
}
let threadEventsRef: ThreadEventPlane | null = null;
let mcpEventsRef: BrokerMcpEvents | undefined;
const durableStore = new SpineBrokerStore({
  kernel: spineBridge.kernel,
  aux: sharedControlPlaneStore?.get() ?? null,
  threadEvents: { publish: (events) => { threadEventsRef?.publish(events); } },
  eventPublisher: {
    notifyCommitted(entries) {
      mcpEventsRef?.capture(entries);
    },
  },
});
const journal = durableStore;
const projection = durableStore;
const runtime = (() => {
  const initialSnapshot = durableStore.hydrateWorkingSnapshot();
  // Schedule the first durable count now so early `/health` probes find one.
  durableStore.peekDurableCounts();
  assertNoReservedStoredAgentNames(initialSnapshot.agents, { localNodeId: nodeId });

  return createInMemoryControlRuntime(initialSnapshot, { localNodeId: nodeId });
})();
const knownInvocations = new BrokerResidency(runtime, durableStore);
replaceControlEventBacklog(runtime.recentEvents(500), 500);
/**
 * Any durable message by id: check live working set, then read straight from Spine.
 */
const readDurableMessage = async (id: string): Promise<MessageRecord | undefined> =>
  runtime.readMessage(id);
/**
 * Any durable conversation by id: check live working set, then read straight from Spine.
 */
const readDurableConversation = async (id: string): Promise<ConversationDefinition | undefined> =>
  (Object.hasOwn(runtime.peek().conversations, id) ? runtime.conversation(id) : undefined)
  ?? durableStore.getConversation(id)
  ?? sharedControlPlaneStore?.get().getConversation(id) ?? undefined;
const bootstrapProjectionOptions = () => undefined;
const routeAliasDatabase = sharedControlPlaneStore?.routeAliasDatabase ?? null;
const integrationSetupService = routeAliasDatabase
  ? new BrokerIntegrationSetupService({ database: routeAliasDatabase, ownerRealmId: meshId, nodeId, snapshot: () => runtime.peek(), verifyCredentials: verifySlackWorkerCredentials })
  : undefined;
const integrationSlackEvents = integrationSetupService && routeAliasDatabase ? new IntegrationSlackEvents(routeAliasDatabase, integrationSetupService) : undefined;
const integrationSlackDelivery = integrationSetupService && routeAliasDatabase ? new IntegrationSlackDeliveryService(routeAliasDatabase, integrationSetupService) : undefined;
// Slack workers do not carry protected-local request signatures yet.
const slackWorkerSupervisor = !localAdminKey && integrationSetupService ? new SlackWorkerSupervisor(integrationSetupService, () => brokerUrl) : undefined;
const routeAliasService = routeAliasDatabase
  ? new BrokerRouteAliasService({
      store: new BrokerRouteAliasStore(routeAliasDatabase),
      ownerRealmId: meshId,
      nodeId,
      operatorActorId: "operator",
      runtimeSnapshot: () => runtime.peek(),
      createId: createRuntimeId,
    })
  : undefined;
// Operator session names: local overlays on harness titles (docs/session-names.md).
const sessionNameService = routeAliasDatabase
  ? new SessionNameService({
      store: new SessionNameStore(routeAliasDatabase),
      nodeId,
      operatorActorId: "operator",
      registry: () => runtime.peek(),
      transcripts: () => getCachedTailDiscovery().transcripts,
    })
  : undefined;
// The agent roster (docs/agent-roster.md): roster numbers and project codes.
const agentRosterService = routeAliasDatabase
  ? new AgentRosterService({
      store: new AgentRosterStore(routeAliasDatabase),
      registry: () => runtime.peek(),
      resolveActiveWindowMs: () => lifecycleInactivityMs(resolveRuntimeLifecycleConfig()),
      resolveIdleFreeMs: () => lifecycleInactivityMs(resolveRuntimeLifecycleConfig()),
      log: (message) => console.log(message),
    })
  : undefined;

// ─── Mesh trust cone: node identity, ingress gate, enrollment ─────────────
// (docs/proposals/mesh-trust-cone.md). The long-term Ed25519 identity anchors
// everything: the gate verifies peer signatures against it, and enrollment
// publishes cards signed by it. An identity minted before 0.7.2 has no ML-DSA-65
// key, and every post-quantum peer refuses its card; the broker owns the
// identity, so it attaches one here (the Ed25519 key and keyId are unchanged).
const nodeIdentity = ensureNodeIdentityPqSigning();
// Freeze the doctor finding at boot. Remote requests cannot trigger identity file reads.
const identityAtStart = inspectNodeIdentityStatus({ supportDirectory });
const nodeIdentityKeyId = nodeKeyId(nodeIdentity.publicKey);
const nodeIdentityFingerprint = nodeFingerprint(nodeIdentity.publicKey);
const readWorkloadSigningJwks = createWorkloadSigningJwksReader();
const brokerBootedAt = Date.now();
// Each agent turn dispatched for an ask carries a credential signed by this
// node key, so an action can name its turn and nothing else can claim it.
const liveTurnWindow = new LiveTurnWindow(darwinSleepClocks());
installTurnCredentialIssuer(createTurnCredentialIssuer({
  liveWindow: liveTurnWindow,
  identity: nodeIdentity,
  nodeId: () => nodeId,
  flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
}));
const verifyTurnCredentialHere = (credential: unknown) => verifyTurnCredential(credential, {
  liveWindow: liveTurnWindow,
  publicKey: nodeIdentity.publicKey,
  nodeId,
  flight: (flightId) => {
    const flight = runtime.peek().flights[flightId];
    return flight && runtime.flightForInvocation(flight.invocationId)?.id === flightId ? flight : undefined;
  },
});
const trustedPeerStore = sharedControlPlaneStore;
// Guest grants (docs/proposals/scout-tailscale.md) share the control-plane
// database but never the trusted_peers table or its tiers.
const guestGrantStore: GuestGrantStore | null = sharedControlPlaneStore
  ? new GuestGrantStore(
      sharedControlPlaneStore.routeAliasDatabase,
      (keyId) => Boolean(trustedPeerStore?.knownTrustedPeerKey(keyId)) || Boolean(meshAccessStore?.knownDevice(keyId)) || Boolean(meshAccessStore?.knownPrincipal(keyId)),
    )
  : null;
const meshAccessStore: MeshAccessStore | null = sharedControlPlaneStore
  ? new MeshAccessStore(sharedControlPlaneStore.routeAliasDatabase, nodeIdentityKeyId,
      (keyId) => keyId === nodeIdentityKeyId || Boolean(trustedPeerStore?.knownTrustedPeerKey(keyId)) || Boolean(guestGrantStore?.knownKey(keyId)))
  : null;
// Bind controller is assigned after the HTTP server stack is built; the gate
// reads forceRemoteEnforce via this ref so §11.6 can key off live listeners.
let meshBindController: MeshBindController | null = null;
let localIrohEntrypoint = resolveIrohMeshEntrypointFromEnv();
// Server-bound identity prevents callers from choosing the guarded listener.
const localIngressSockets = new WeakMap<object, LocalListenerKind>();
const tailscaleListenerGuard = createTailscaleListenerGuard({ port, socketPath: brokerSocketPath });
const eventsAuthority = process.env.OPENSCOUT_MCP_EVENTS === "1" && sharedControlPlaneStore ? createLoopbackAuthority("mcp-events") : undefined;
const meshIngressGate = createMeshIngressGate({
  verifyTurnCredential: verifyTurnCredentialHere,
  eventsAuthority,
  guardedLocalListener: (socket) => {
    if (localAdminKey) return false; // Explicit protected mode keeps its own policy/errors.
    const listener = localIngressSockets.get(socket);
    return Boolean(listener && tailscaleListenerGuard.isGuarded(listener));
  },
  irohEndpointId: () => localIrohEntrypoint?.endpointId,
  localAdminKey,
  attributionKey,
  keyConflict: (id) => [Boolean(trustedPeerStore?.knownTrustedPeerKey(id)), Boolean(guestGrantStore?.knownKey(id)), Boolean(meshAccessStore?.knownDevice(id)), Boolean(meshAccessStore?.knownPrincipal(id))].filter(Boolean).length > 1,
  scopedAccess: meshAccessStore ? {
    knownDevice: (keyId) => meshAccessStore.knownDevice(keyId),
    accept: (proof) => meshAccessStore.acceptDelegation(proof.delegation),
    verify: (envelope) => {
      if (!scopedAccessAvailable()) throw new Error("scoped access requires protected local ingress");
      return meshAccessStore.verifyDelegation((envelope as { delegation: import("./mesh-access.js").AccessDelegation }).delegation);
    },
  } : undefined,
  mode: meshGateMode,
  destinationKeyId: nodeIdentityKeyId,
  bootedAt: brokerBootedAt,
  lookupPeer: (keyId) => {
    const peer = trustedPeerStore?.trustedPeer(keyId);
    if (!peer) return undefined;
    const pqPublicKey = trustedPeerPqSigningKey(peer.metadata);
    return { publicKey: peer.publicKey, tier: peer.tier, label: peer.label, ...(pqPublicKey ? { pqPublicKey } : {}) };
  },
  onLearnPeerPqKey: (card) => learnPeerPqKeyFromCard(card),
  lookupGuest: (keyId) => {
    const grant = guestGrantStore?.activeByKeyId(keyId);
    return grant
      ? { publicKey: grant.publicKey, grantId: grant.id, label: grant.label, ...(grant.pqPublicKey ? { pqPublicKey: grant.pqPublicKey } : {}) }
      : undefined;
  },
  nonceClaim: localAdminNonceClaim(trustedPeerStore
    ? {
        claim: (keyId, nonce, now) =>
          trustedPeerStore.claimPeerNonce(keyId, nonce, now, PEER_AUTH_MAX_SKEW_MS),
      }
    : new PeerNonceCache()),
  logger: {
    warn: (message, detail) =>
      detail === undefined ? console.warn(message) : console.warn(message, detail),
  },
  forceRemoteEnforce: () => meshBindController?.hasNonLoopbackListener() ?? false,
});
const trustEnrollmentService = new TrustEnrollmentService({
  keyId: nodeIdentityKeyId,
  publicKey: nodeIdentity.publicKey,
  nodeId,
  fingerprint: nodeIdentityFingerprint,
}, undefined, change => operatorAttentionService.notifyMeshEnrollment(change));
const trustEndpointRateLimiter = new TrustEndpointRateLimiter();
function scopedAccessAvailable(): boolean {
  if (!meshAccessStore || !localAdminKey || effectiveGateMode() !== "enforce") return false;
  return meshAccessStore.healthy();
}
const signedNodeCard = createSignedNodeCardCache(() => nodeIdentity);
function currentSignedNodeCard() {
  const bind = meshBindController?.getState();
  const endpoints = bind && bind.endpoints.length > 0 ? bind.endpoints : [brokerUrl];
  return signedNodeCard({
    nodeId,
    label: nodeName,
    version: loadOpenScoutRuntimeBuildIdentity().version ?? "dev",
    capabilities: [...(currentLocalNode().capabilities ?? []), ...(scopedAccessAvailable() ? ["scout-access/1"] : [])],
    endpoints,
    ...(bind?.tlsSpkiFingerprint
      ? { tls: { spkiFingerprint: bind.tlsSpkiFingerprint } }
      : {}),
  });
}
function effectiveGateMode() {
  return localAdminKey || meshBindController?.hasNonLoopbackListener() ? "enforce" as const : meshGateMode;
}

/**
 * This daemon's own signed peer client for broker→broker sends (mesh trust
 * cone §5). Peers enrolled in trusted_peers — joined to snapshot nodes by
 * broker URL or advertised HTTP alias — are pinned to their enrolled key ID.
 * Missing, unreachable, or mismatched cards never permit unsigned sends.
 * Peers with no enrolled key ID keep the legacy rollout fallback. The shared
 * `meshPeerFetch` singleton stays unwired (the store is keyed by key ID, not
 * base URL, so the join only exists here in the daemon).
 */
function trustedPeersForBrokerBaseUrl(baseUrl: string) {
  return trustedPeerStore ? trustedMeshPeersForBrokerUrl(
    baseUrl,
    Object.values(runtime.peek().nodes),
    trustedPeerStore.listTrustedPeers(),
  ) : [];
}

/**
 * Whether every active key trusted at a broker URL belongs to one node, so a
 * send there reaches that node whichever of its keys the peer presents. Keys
 * on hold never count.
 */
function brokerUrlTrustedOnlyFor(nodeId: string, baseUrl: string): boolean {
  const peers = trustedPeersForBrokerBaseUrl(baseUrl);
  return peers.length > 0 && peers.every((peer) => peer.nodeId === nodeId);
}

/**
 * Keys of one machine went on hold. Tell the operator once per key, in one
 * line in the system channel, and log one line. A key already on hold is not
 * put on hold again, so this never repeats for it.
 */
function tellOperatorKeysHeld(inUse: TrustedPeerRecord, held: readonly TrustedPeerRecord[]): void {
  if (held.length === 0) return;
  const machine = (inUse.nodeId ? runtime.node(inUse.nodeId)?.name : undefined) || inUse.label;
  // A node name is the peer's own claim: one plain line in the log.
  const logName = machine.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80);
  console.log(`[openscout-runtime] mesh: ${logName} uses key ${inUse.keyId.slice(0, 12)}; put its other key${held.length === 1 ? "" : "s"} ${held.map((peer) => peer.keyId.slice(0, 12)).join(", ")} on hold`);
  for (const peer of held) {
    try {
      operatorAttentionService.queueMeshKeyHeld({
        text: meshKeyHeldNotice(machine, peer),
        ...(inUse.nodeId ? { nodeId: inUse.nodeId } : {}),
        heldKeyId: peer.keyId,
        inUseKeyId: inUse.keyId,
      });
    } catch (error) {
      console.warn(`[openscout-runtime] mesh: could not tell the operator about a held key: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Several trusted keys claimed one broker URL and the peer there proved one.
 * The node's other keys are stale, so they go on hold, not revoked. Keys of
 * other nodes stay trusted (`holdStaleMeshPeers`).
 */
function holdStalePeerKeys(_baseUrl: string, kept: TrustedPeerRecord, others: readonly TrustedPeerRecord[]): void {
  if (!trustedPeerStore) return;
  tellOperatorKeysHeld(kept, holdStaleMeshPeers(trustedPeerStore, kept, others));
}

/** An enrollment under a new key put the node's old ones on hold (`upsertTrustedPeer`). */
function tellOperatorKeysSuperseded(peer: TrustedPeerRecord, superseded: readonly string[]): void {
  if (!trustedPeerStore || superseded.length === 0) return;
  const held = trustedPeerStore.listHeldTrustedPeers().filter((record) => superseded.includes(record.keyId));
  tellOperatorKeysHeld(peer, held);
}

const daemonMeshPeerFetch = createMeshPeerFetch({
  loadIdentity: () => nodeIdentity,
  trustedPeers: (baseUrl) => trustedPeersForBrokerBaseUrl(baseUrl),
  onConflictResolved: holdStalePeerKeys,
  onVerifiedPeerCard: (card) => {
    notePresentedPeerVersion(card);
    learnPeerPqKeyFromCard(card);
  },
  localNodeCard: () => currentSignedNodeCard(),
});

/** Where an agent runs. One just created for an ask has a home node before it has an endpoint. */
function nodeRunningAgent(agentId: string): string | undefined {
  const snapshot = runtime.peek();
  return homeEndpointForAgent(snapshot, agentId)?.nodeId ?? snapshot.agents[agentId]?.homeNodeId;
}

/** The machine a caller names, counting only peers whose trust stands now. */
function resolveTrustedMeshHost(host: string): ReturnType<typeof resolveMeshHost> {
  const snapshot = runtime.peek();
  const trustedNodeIds = new Set(
    (trustedPeerStore?.listTrustedPeers() ?? [])
      .filter((peer) => !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now()))
      .flatMap((peer) => peer.nodeId ? [peer.nodeId] : []),
  );
  return resolveMeshHost({
    host,
    localNode: snapshot.nodes[nodeId],
    nodes: Object.values(snapshot.nodes).filter((node) => node.meshId === meshId),
    trustedNodeIds,
    isReachable: isReachableMeshNode,
  });
}

/**
 * The version in the last card each enrolled peer presented. A node record can
 * be older: with direct discovery off, only its liveness is refreshed. A card is
 * self-signed, so only an enrolled key may speak for its node.
 */
const presentedPeerVersions = new Map<string, string>();
function notePresentedPeerVersion(card: SignedNodeCard): void {
  try {
    const peerNodeId = trustedPeerStore?.trustedPeer(card.keyId)?.nodeId;
    if (peerNodeId) presentedPeerVersions.set(peerNodeId, card.version);
  } catch {
    // Only a diagnosis reads this; a send never waits on it.
  }
}

function reportedBuildForNode(peerNodeId: string): ScoutNodeBuild {
  const recorded = readScoutNodeBuild(runtime.node(peerNodeId));
  const presented = readScoutNodeBuild({ version: presentedPeerVersions.get(peerNodeId) });
  // A recorded commit belongs to the recorded version, not to a newer one.
  return !presented.version || presented.version === recorded.version ? recorded : presented;
}

// Scout 0.7.2: a peer enrolled before 0.7.2 has no ML-DSA-65 key on file;
// learn it from its verified hybrid card (bound by the enrolled Ed25519 key).
function learnPeerPqKeyFromCard(card: SignedNodeCard): "stored" | "unchanged" | "conflict" | "unknown" {
  {
    if (!card.pqSigning || !trustedPeerStore) return "unknown";
    try {
      const outcome = trustedPeerStore.learnTrustedPeerPqSigningKey(card.keyId, card.pqSigning.publicKey);
      if (outcome === "stored") {
        console.log(`[openscout-runtime] mesh: stored the ML-DSA-65 key of ${card.label} (${card.keyId.slice(0, 12)}) from its signed card`);
      } else if (outcome === "conflict") {
        console.warn(`[openscout-runtime] mesh: ${card.label} (${card.keyId.slice(0, 12)}) presents an ML-DSA-65 key that differs from the one on file; it is not replaced. Revoke and re-enroll that peer if its key really changed.`);
      }
      return outcome;
    } catch (error) {
      console.warn(`[openscout-runtime] mesh: could not store a peer ML-DSA-65 key: ${error instanceof Error ? error.message : String(error)}`);
      return "unknown";
    }
  }
}

const threadEvents = new ThreadEventPlane({
  nodeId,
  runtime,
  projection,
});
threadEventsRef = threadEvents;
const jetStreamService: BrokerJetStreamService | null = null;
const sessionShares = new SessionShares(() => getCachedTailDiscovery().transcripts);
const operatorHub = new OperatorHubStore(join(supportDirectory, "operator-hub.json"));
const mcpEvents = process.env.OPENSCOUT_MCP_EVENTS === "1" && sharedControlPlaneStore
  ? new BrokerMcpEvents(sharedControlPlaneStore.routeAliasDatabase, {
      spine: { head: () => spineBridge.kernel.reader.head(), page: after => durableStore.eventRecoveryPage(after) },
      ownsSession: (p, id) => runtime.endpointsForAgent(p.agentId, { nodeId, includeOffline: true }).some(e => e.sessionId === id),
      wake: async (p, sessionId, notice) => {
        const endpoint = runtime.endpointsForAgent(p.agentId, { nodeId }).find(e => e.sessionId === sessionId);
        if (!endpoint) return false;
        // Do not turn untrusted summaries or message text into prompts.
        const { subject, seq, ts, state, flightId } = notice;
        return (await deliverInPlace({ sessionId, harness: endpoint.harness, requireExactHarness: true,
          body: "Scout event: " + JSON.stringify({ subject, seq, ts, state, flightId }) })).ok;
      },
      flight: (id) => runtime.flight(id),
      work: (id) => runtime.collaborationRecord(id),
      channel: (id) => runtime.conversation(id),
    }, { permits: (principal, target) => operatorHub.permits(principal, { ...target, host: nodeId }) })
  : undefined;
mcpEventsRef = mcpEvents;
if (mcpEvents) observeLifecycle(event => {
  const observation = lifecycleObservation(event);
  if (observation) mcpEvents.observeSession(observation);
});
const runDurableWrite = durableStore.runWrite;
const commitDurableEntries = durableStore.commitEntries;
const applyProjectedEntries = durableStore.applyProjectedEntries;
const meshBundleService = new BrokerMeshBundleService({
  durableWorkItem: id => journal.getCollaborationRecord(id),
  nodeId,
  runtime,
  commitEntries: commitDurableEntries,
});
const applyMeshBundleDurably = meshBundleService.applyBundle;
const activeInvocationTasks = new Map<string, Promise<void>>();
const activeTurnTracker = new ActiveTurnTracker();
const lastFlightInterruptReceipts = new Map<string, TurnActuationResult>();

function recordFlightInterruptReceipt(flightId: string, receipt: TurnActuationResult): void {
  lastFlightInterruptReceipts.set(flightId, receipt);
  if (lastFlightInterruptReceipts.size > 512) {
    const oldest = lastFlightInterruptReceipts.keys().next().value;
    if (oldest) lastFlightInterruptReceipts.delete(oldest);
  }
}

function brokerTurnActuatorDeps(
  attribution?: ScoutAttribution,
  allowVerifiedLocalFleetUi = false,
  steerRequester = attribution,
): Required<Pick<BrokerTurnActuatorDeps, "tracker" | "isUiFallbackAllowed" | "externalCloudSteerRefusal">> {
  return {
    externalCloudSteerRefusal: (endpoint, sessionId, prompt) => externalCloudSteerRefusal({
      endpoint, sessionId, prompt, requesterId: steerRequester?.actorId, attribution: steerRequester,
    }, { steerApprovals: cloudSteerApprovals }),
    tracker: activeTurnTracker,
    isUiFallbackAllowed: () => {
      // Never allow remote mesh peers, scoped shares, turn-restricted callers,
      // or unattributed callers to actuate the local live desktop.
      if (!attribution) return false;
      if (attribution.peerKeyId || attribution.rootPeerKeyId) return false;
      if (attribution.via?.shareId || attribution.via?.grantId || attribution.via?.deviceId) return false;
      if (attribution.source === "scoped" || attribution.source === "turn") return false;
      const localVerified = attribution.source === "local-admin" || allowVerifiedLocalFleetUi;
      if (!localVerified) return false;
      try {
        return operatorHub.evaluateComputer(
          { agent: attribution.actorId || "scout", local: true, identityVerified: true },
          "live_desktop",
        ).effect === "allow";
      } catch {
        return false;
      }
    },
  };
}
const memoryTrim = new MemoryTrim((clearTerminalCache = true) => knownInvocations.rotate(Date.now(), clearTerminalCache), () => {
  clearGitBranchCache();
  durableStore.shrinkMemory();
});
setInterval(() => knownInvocations.rotate(), 60_000).unref();
const meshHttpService = new BrokerMeshHttpService({
  recordAuthorityMessage: message => durableRecords.recordMessageUnderWriter(message, { dedupeExisting: true, localOnly: true, enqueueProjection: false }),
  nodeId,
  runtime,
  runDurableWrite,
  applyMeshBundle: applyMeshBundleDurably,
  commitEntries: commitDurableEntries,
  applyProjectedEntries,
  invocationSnapshotFor: async (invocationId) => {
    const invocation = knownInvocations.get(invocationId);
    const flight = runtime.flightForInvocation(invocationId);
    if ((invocation && flight) || sqliteDisabled) return { invocation, flight };
    const historical = await projection.readInvocationSnapshot(invocationId);
    return {
      invocation: invocation ?? historical.invocation ?? undefined,
      flight: flight ?? historical.flight ?? undefined,
    };
  },
  messageFor: messageId => runtime.readMessage(messageId),
  rememberInvocation: (invocation) => {
    knownInvocations.remember(invocation);
  },
  completeInvocationsForBrokerReply: (message) => messageService.completeInvocationsForBrokerReply(message),
  trackOperatorQuestion: trackMeshOperatorQuestion,
  localEndpointForActor: (actorId) => Object.values(runtime.peek().endpoints).find((endpoint) =>
    endpoint.agentId === actorId
    && endpoint.nodeId === nodeId
    && endpoint.state !== "offline"
    && endpoint.state !== "failed"
    && endpoint.state !== "stopped"),
  runDispatchJob: (job, invocation) => invocationDispatchService.runDispatchJob(job, invocation),
  warn: (message, detail) => console.warn(message, detail),
});
const meshForwardingService = new BrokerMeshForwardingService({
  nodeId,
  runtime,
  currentLocalNode,
  buildForNode: reportedBuildForNode,
  invocationFor: (invocationId) => knownInvocations.get(invocationId),
  endpointForAgent: (agentId) => homeEndpointForAgent(runtime.peek(), agentId),
  projectRootForTarget: brokerTargetProjectRoot,
  peerFetch: daemonMeshPeerFetch,
});
const sseKeepAliveIntervalMs = Number.parseInt(process.env.OPENSCOUT_SSE_KEEPALIVE_MS ?? "15000", 10);
const controlStreams = new BrokerControlStreamService({
  heartbeatMs: sseKeepAliveIntervalMs,
  feedHead: {
    read: () => spineBridge.kernel.reader.head(),
    subscribe: changed => spineBridge.kernel.writer.subscribeHead(changed),
  },
  enqueueEvent: () => {},
  findDeliveryById: (deliveryId) => durableStore.getDelivery(deliveryId),
  listDeliveries: (options) => durableStore.listDeliveries(options),
  messageById: (messageId) => readDurableMessage(messageId),
  invocationById: (invocationId) => knownInvocations.get(invocationId),
  // Reads the same registered source the tRPC subscribe path uses, so both
  // transports hand a new subscriber the identical current value.
  presenceSnapshot: () => snapshotPresenceControlEvents(),
});
const operatorActorId = "operator";
let attachmentService: BrokerAttachmentService | undefined;
let attachmentBlobStore: AttachmentBlobStore | undefined;
const durableRecords: BrokerDurableRecordStore = new BrokerDurableRecordStore({
  journaledNode: (nodeId) => journal.journaledNode(nodeId),
  assertMessageAdmission: message => {
    if (!message.attachments?.some(a => a.blob !== undefined)) return;
    if (!attachmentService) throw new AttachmentError("attachments_unavailable");
    attachmentService.assertMessageAdmission(message);
  },
  localNodeId: nodeId,
  operatorActorId,
  completionCurrentFlight: id => journal.getCurrentFlightForInvocation(id),
  completionFlight: id => journal.getFlight(id),
  completionInvocation: id => journal.getInvocation(id),
  authorizeReplyCompletion: (invocation, reply): boolean => externalSessionService.authorizesReplyCompletion(invocation, reply),
  runtime,
  durableStore,
  invocationDispatchJobFor: (jobId) => journal.getInvocationDispatchJob(jobId),
  // Queried before agent/actor deletes so journaled entries carry the
  // membership preimage the conversation projection needs (member rows
  // cascade-delete with the actor).
  memberConversationIds: sharedControlPlaneStore
    ? (actorId: string) => sharedControlPlaneStore.memberConversationIds(actorId)
    : undefined,
});
const upsertNodeDurably = durableRecords.upsertNode;
const upsertActorDurably = durableRecords.upsertActor;
const upsertAgentDurably = durableRecords.upsertAgent;
const upsertEndpointRecordDurably = durableRecords.upsertEndpoint;
async function upsertEndpointDurably(endpoint: AgentEndpoint): Promise<void> {
  await upsertEndpointRecordDurably(endpoint);
  await mirrorObservedTmuxSessionToRelayEndpoints(endpoint);
}
const deleteEndpointDurably = durableRecords.deleteEndpoint;
const deleteAgentDurably = durableRecords.deleteAgent;
const deleteActorDurably = durableRecords.deleteActor;
const upsertConversationDurably = durableRecords.upsertConversation;
const upsertBindingDurably = durableRecords.upsertBinding;
const recordCollaborationDurably = durableRecords.recordCollaboration;
const appendCollaborationEventDurably = durableRecords.appendCollaborationEvent;
const recordMessageDurably = durableRecords.recordMessage;
const recordInvocationDurably = durableRecords.recordInvocation;
const recordInvocationDispatchJobDurably = durableRecords.recordInvocationDispatchJob;
const conversationService = new BrokerConversationService({
  nodeId,
  operatorActorId,
  dispatcherAgentId: SCOUT_DISPATCHER_AGENT_ID,
  runtime,
  operatorDisplayName: operatorActorDisplayName,
  createChannelId: () => mintChannelId(randomUUID),
  upsertActor: upsertActorDurably,
  updateConversation: durableRecords.updateConversation,
});
const meshDiscoveryService = new BrokerMeshDiscoveryService({
  nodeId,
  brokerUrl,
  defaultPort: port,
  meshId,
  seedUrls,
  nodeLocalProductAgentIds,
  runtime,
  upsertNode: upsertNodeDurably,
  upsertAgent: upsertAgentDurably,
  notifyPeerOnline: (peerNodeId) => peerDelivery.notifyPeerOnline(peerNodeId),
  trustedPeerNodeIds: () => new Set(
    trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? [],
  ),
  directDiscoveryEnabled: () => directNetworkingEnabled(),
  fetchPeerAgents: (peerBrokerUrl) => fetchPeerAgents(peerBrokerUrl, daemonMeshPeerFetch),
  log: (message) => console.log(message),
});
const deliveryStore = new BrokerDeliveryStore({
  journal,
  durableStore,
  nodeId,
  createEventId: () => createRuntimeId("evt"),
  publishEvent: (event) => controlStreams.streamEvent(event),
});
const recordDeliveryDurably = deliveryStore.recordDelivery;
const recordDeliveryAttemptDurably = deliveryStore.recordDeliveryAttempt;
const heartbeatDurableActionDurably = deliveryStore.heartbeatDurableAction;
const updateDeliveryStatusDurably = deliveryStore.updateDeliveryStatus;
const claimDeliveryDurably = deliveryStore.claimDelivery;
const readCursorStore = new BrokerReadCursorStore({
  runtime,
  projection,
  durableStore,
  operatorActorId,
  nodeId,
  ensureActor: ensureBrokerActorForDelivery,
  readMessage: readDurableMessage,
  readConversation: readDurableConversation,
  readLatestMessage: (conversationId) => journal.latestMessageForConversation(conversationId),
  readCursorFromStore: (conversationId, actorId) => journal.getReadCursor(conversationId, actorId),
  listCursorsFromStore: (conversationId) => journal.listReadCursorsForConversation(conversationId),
  journal,
  updateDeliveryStatusIf: deliveryStore.updateDeliveryStatusIf,
});
const listReadCursorsForConversation = readCursorStore.listForConversation;
const resolveReadCursor = readCursorStore.resolve;
const recordReadCursorDurably = readCursorStore.record;
const acknowledgeDeliveriesForReadCursor = readCursorStore.acknowledgeDeliveries;
const deliveryHttpService = new BrokerDeliveryHttpService({
  listInboxItems: (options) => controlStreams.listInboxItems(options),
  inboxItemForDelivery: (delivery) => controlStreams.inboxItemForDelivery(delivery),
  claimDelivery: claimDeliveryDurably,
  updateDeliveryStatus: updateDeliveryStatusDurably,
  listDeliveries: (options) => journal.listDeliveries(options),
  listDeliveryAttempts: (deliveryId) => journal.listDeliveryAttempts(deliveryId),
  recordDeliveryAttempt: recordDeliveryAttemptDurably,
});
const durableActionHttpService = new BrokerDurableActionHttpService({
  runDurableWrite,
  commitEntries: commitDurableEntries,
  heartbeatDurableAction: heartbeatDurableActionDurably,
  getDurableAction: (actionId) => journal.getDurableAction(actionId),
});
const manualReviewOccurrences = new ManualReviewOccurrenceService({
  authorityCellId: nodeId,
  runDurableWrite,
  commitEntries: commitDurableEntries,
  getDurableAction: (actionId) => journal.getDurableAction(actionId),
});
// A dispatch starts one ordinary ask. The acceptance service and its receipt
// ledger decide whether a repeated request ID may run.
const manualReviewDispatch = new ManualReviewDispatchService({
  authorityCellId: nodeId,
  runDurableWrite,
  commitEntries: commitDurableEntries,
  getDurableAction: (actionId) => journal.getDurableAction(actionId),
  deliver: request => deliveryAcceptanceService.accept(request),
  readAskReceipt: (requesterId, requestId) => requestReceipts.get(requesterId, requestId, "deliver"),
});
// A Board review routine is a saved reviewer for one Board channel. A run
// reads the board through the adapter below and then goes through the two
// services above, like every other manual review.
const manualReviewBoard = new ManualReviewBoardService({
  routines: new ManualReviewBoardRoutineStore({
    authorityCellId: nodeId,
    runDurableWrite,
    commitEntries: commitDurableEntries,
    getDurableAction: (actionId) => journal.getDurableAction(actionId),
    listDurableActions: (kind) => journal.listDurableActionsByKind(kind),
  }),
  occurrences: manualReviewOccurrences,
  dispatch: manualReviewDispatch,
  board: () => vercelBoardService,
});
const workLifecycleRegistry = new WorkLifecycleRegistry(workLifecycleDirectory(controlHome), message => console.warn(message));
const manualReviewBoardTickets = new ManualReviewBoardTickets({
  work: id => journal.getCollaborationRecord(id),
  occurrence: id => manualReviewOccurrenceOf(journal.getDurableAction(id)),
  latestFlight: id => journal.newestFlightForWork(id),
  lifecycle: work => workLifecycleRegistry.forRecord(work),
  children: id => Object.values(runtime.peek().collaborationRecords).filter(
    (record): record is import("@openscout/protocol").WorkItemRecord => record.kind === "work_item" && record.parentId === id,
  ),
  write: runDurableWrite,
  commit: async (record, events) => {
    await commitDurableEntries([
      { kind: "collaboration.record", record },
      ...events.map(event => ({ kind: "collaboration.event.record" as const, event })),
    ], async () => {
      await runtime.upsertCollaboration(record);
      for (const event of events) await runtime.appendCollaborationEvent(event);
    });
  },
});
const workLifecycles = new BrokerWorkLifecycleService({
  registry: workLifecycleRegistry,
  durableStore,
  runtime,
  listEvents: options => journal.listCollaborationEvents(options),
  childrenOf: recordId => Object.values(runtime.peek().collaborationRecords).filter(record => record.parentId === recordId),
  listWorkItems: () => Object.values(runtime.peek().collaborationRecords).filter((record): record is WorkItemRecord => record.kind === "work_item"),
  durableWorkItem: workId => journal.getCollaborationRecord(workId),
  durableWorkItems: workIds => journal.getWorkItems(workIds),
  latestFlightForWork: workId => journal.newestFlightForWork(workId),
  requestReceipts: () => requestReceipts,
  createId: createRuntimeId,
  operatorActorId,
});
// Handoffs: the lead offers work to one agent, and that agent accepts it here.
const workHandoffs = new BrokerWorkHandoffService({
  work: workLifecycles,
  deliveryReceipt: (actorId, requestId) => deliveryAcceptanceService.deliveryReceipt(actorId, requestId),
  directory: () => runtime.peek(),
  flight: flightId => runtime.flight(flightId) ?? journal.getFlight(flightId) ?? undefined,
  deliver: (request, handoffActorId) => deliveryAcceptanceService.accept(request, { handoffActorId }),
  createId: createRuntimeId,
  nodeId,
  operatorActorId,
});
// Boards: the lifecycle board with each card's content, for clients that read only the runtime.
const boards = new BrokerBoardService({
  work: workLifecycles,
  defaultLifecycleId: workLifecycleRegistry.defaultId,
  registry: () => runtime.peek(),
  latestEvents: recordIds => journal.latestCollaborationEvents(recordIds),
});
// Derived records: written only through this service; asks for pending ones
// start only when a lifecycle station names where its agent runs.
const derivedRecords = new BrokerDerivedRecordService({
  registry: workLifecycleRegistry,
  durableStore,
  runtime,
  listWorkItems: () => Object.values(runtime.peek().collaborationRecords).filter((record): record is WorkItemRecord => record.kind === "work_item"),
  deliver: request => deliveryAcceptanceService.accept(request),
  producerActorId: "scout.deriver",
  nodeId,
  warn: (message, error) => console.warn(message, error ?? ""),
});
const workItemStore = new BrokerWorkItemStore({
  runtime,
  durableStore,
  placeWorkChange: (before, after, context) => before.kind === "work_item" && after.kind === "work_item"
    ? placeRuntimeChange(workLifecycleRegistry.forRecord(before), before, after, context)
    : { record: after },
  durableFlight: (flightId) => journal.getFlight(flightId),
  durableWorkItem: (workId) => journal.getCollaborationRecord(workId),
  newestFlightForWork: workId => journal.newestFlightForWork(workId),
  durableCurrentFlight: id => journal.getCurrentFlightForInvocation(id),
  createId: createRuntimeId,
  warn: (message, error) => (error === undefined ? console.warn(message) : console.warn(message, error)),
  operatorActorId,
});
const recordDeliveryWorkItemIfNeeded = workItemStore.recordDeliveryWorkItemIfNeeded;
const deliveryWorkItemResolutionForTell = workItemStore.deliveryWorkItemResolutionForTell;
const promoteInvocationFlightToWork = workItemStore.promoteInvocationFlightToWork;
let workPromotionRecovery: Promise<unknown> | undefined;
function recoverTerminalWorkPromotions(): void {
  if (workPromotionRecovery) return;
  workPromotionRecovery = workItemStore.recoverTerminalWorkPromotions(journal.listPendingWorkPromotionFlights())
    .catch((error) => console.warn("[openscout-runtime] work promotion recovery failed:", error))
    .finally(() => { workPromotionRecovery = undefined; });
}
async function reconcileExistingFailedWork(): Promise<void> {
  let cursor: { afterCreatedAt: number; afterId: string } | undefined;
  for (;;) {
    const page = journal.listCollaborationRecords({ kind: "work_item", state: "waiting", orderByCreatedAt: true, ...cursor, limit: 100 });
    if (!page.length) return;
    await workItemStore.reconcileFailedWorkItems(page);
    const last = page.at(-1)!;
    cursor = { afterCreatedAt: last.createdAt, afterId: last.id };
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
async function reconcileInactiveCollaborationWork(reason: "startup" | "periodic"): Promise<void> {
  const now = Date.now();
  const config = resolveRuntimeLifecycleConfig({ now });
  const inactivityMs = lifecycleInactivityMs(config);
  const reviewStaleMs = lifecycleReviewStaleMs(config);
  const totals = { cancelledExecution: 0, landedCompleted: 0, dormantHuman: 0 };
  const activeFlightWorkIds = new Set<string>();
  const snap = runtime.peek();
  for (const flight of Object.values(snap.flights)) {
    if (isTerminalFlightState(flight.state)) continue;
    const inv = knownInvocations.get(flight.invocationId) ?? snap.invocations[flight.invocationId];
    const workId = inv && workItemStore.workIdForInvocation(inv);
    if (workId) activeFlightWorkIds.add(workId);
  }
  const hasActiveFlight = (workId: string) => activeFlightWorkIds.has(workId);
  const buckets: ReadonlyArray<{ kind: "work_item" | "question"; state: string }> = [
    { kind: "work_item", state: "working" },
    { kind: "work_item", state: "waiting" },
    { kind: "work_item", state: "review" },
    { kind: "question", state: "open" },
  ];
  for (const bucket of buckets) {
    let cursor: { afterCreatedAt: number; afterId: string } | undefined;
    for (;;) {
      const page = journal.listCollaborationRecords({
        kind: bucket.kind,
        state: bucket.state,
        orderByCreatedAt: true,
        ...cursor,
        limit: 100,
      });
      if (!page.length) break;
      const pageResult = await workItemStore.reconcileInactiveCollaborationRecords(page, {
        now,
        inactivityMs,
        reviewStaleMs,
        hasActiveFlight,
      });
      totals.cancelledExecution += pageResult.cancelledExecution;
      totals.landedCompleted += pageResult.landedCompleted;
      totals.dormantHuman += pageResult.dormantHuman;
      const last = page.at(-1)!;
      cursor = { afterCreatedAt: last.createdAt, afterId: last.id };
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  if (totals.cancelledExecution + totals.landedCompleted + totals.dormantHuman > 0) {
    console.log(
      `[openscout-runtime] collaboration lifecycle (${reason}, >${config.inactivityHours}h / ${config.reviewStaleDays}d): `
      + `${totals.cancelledExecution} abandoned closed, ${totals.landedCompleted} completed landed, `
      + `${totals.dormantHuman} untouched human review/question(s) aged to dormant`,
    );
  }
}
const wakeLocalSessionForBroker = (input: ExactSessionWakeInput): Promise<LocalSessionWakeResult> =>
  wakeLocalHarnessSession({
    nodeId,
    registry: { upsertActor: upsertActorDurably, upsertEndpoint: persistEndpoint },
    snapshotEndpoints: () => runtime.peek().endpoints,
    actorFor: (actorId) => runtime.peek().actors[actorId],
    harnessSupportsResume: (harness) => Boolean(findHarnessEntry(harness)?.resume),
    observeEndpointSession: observeLocalAgentEndpointSession,
    probeInPlace: (probe) => probeInPlaceConfirmed(probe),
    log: (message) => console.log(message),
  }, input);

const deliveryRouter = new BrokerDeliveryRouter({
  runtimeSnapshot: () => runtime.peek(),
  nodeId,
  isInactiveLocalAgent,
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
  routeAliasService,
  rosterService: agentRosterService,
  wakeExactHarnessSession: async (input) => {
    const requestedHost = input.host?.trim();
    if (requestedHost) {
      if (input.forkKey) {
        const snapshot = runtime.peek();
        const trustedNodeIds = new Set(
          trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? [],
        );
        const hostResolution = resolveMeshHost({
          host: requestedHost,
          localNode: runtime.node(nodeId) ?? { id: nodeId, meshId, name: nodeName } as NodeDefinition,
          nodes: Object.values(snapshot.nodes),
          trustedNodeIds,
          isReachable: isReachableMeshNode,
        });
        if (hostResolution.kind !== "local") {
          return {
            ok: false,
            reason: "session_fork_unavailable",
            detail: `session ${input.nativeSessionId} runs on host "${requestedHost}" and cannot be forked for thread ${input.forkKey} from this node`,
          };
        }
      }
      const snapshot = runtime.peek();
      const trustedNodeIds = new Set(
        trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? [],
      );
      const hostResolution = resolveMeshHost({
        host: requestedHost,
        localNode: runtime.node(nodeId) ?? { id: nodeId, meshId, name: nodeName } as NodeDefinition,
        nodes: Object.values(snapshot.nodes),
        trustedNodeIds,
        isReachable: isReachableMeshNode,
      });
      if (hostResolution.kind === "local") {
        const localWake = await wakeLocalSessionForBroker(input);
        return localWake.ok
          ? (localWake.forkedSession ? { ok: true, forkedSession: localWake.forkedSession } : { ok: true })
          : localWake;
      }
      if (hostResolution.kind === "unknown") {
        return {
          ok: false,
          reason: "session_host_unknown",
          detail: `no mesh node is known as host "${requestedHost}"${hostResolution.knownHosts.length ? ` (known: ${hostResolution.knownHosts.join(", ")})` : ""}`,
        };
      }
      if (hostResolution.kind === "ambiguous") {
        return {
          ok: false,
          reason: "session_ambiguous",
          detail: `host "${requestedHost}" matches multiple mesh nodes (${hostResolution.nodes.map((node) => node.id).join(", ")}); use an exact node id`,
        };
      }
      if (hostResolution.kind === "not_trusted") {
        return {
          ok: false,
          reason: "session_host_not_trusted",
          detail: `host "${requestedHost}" (${hostResolution.node.id}) is not a trusted mesh peer`,
        };
      }
      // Try the specific peer even if cached `lastSeenAt` marked it unreachable,
      // so a stale heartbeat timestamp never blocks a live peer that answers now.
      const targetPeer = hostResolution.node;
      const scopedWake = await wakeSessionOnPeers({
        localNodeId: nodeId,
        peers: [targetPeer],
        postJson: (brokerBaseUrl, path, payload) => postMeshPeerJson(
          brokerBaseUrl,
          path,
          payload,
          daemonMeshPeerFetch,
          { timeoutMs: 15_000 },
        ),
        registry: { upsertActor: upsertActorDurably, upsertEndpoint: persistEndpoint },
        log: (message) => console.log(message),
      }, input);
      if (scopedWake.ok) {
        return scopedWake.forkedSession ? { ok: true, forkedSession: scopedWake.forkedSession } : { ok: true };
      }
      const peerFailure = scopedWake.failures?.[0];
      if (peerFailure && peerFailure.reason !== "peer_unreachable") {
        const remediationSuffix = peerFailure.remediation ? ` (${peerFailure.remediation})` : "";
        return {
          ok: false,
          reason: peerFailure.reason,
          detail: `[${peerFailure.host}] ${peerFailure.detail ?? peerFailure.reason}${remediationSuffix}`,
          ...(peerFailure.remediation ? { remediation: peerFailure.remediation } : {}),
        };
      }
      if (peerFailure?.reason === "peer_unreachable") {
        return {
          ok: false,
          reason: "session_host_unreachable",
          detail: `host "${requestedHost}" (${targetPeer.id}) could not be reached: ${peerFailure.detail ?? "unreachable"}`,
        };
      }
      return {
        ok: false,
        reason: "session_unknown",
        detail: `no harness session store entry for ${input.nativeSessionId} on host "${requestedHost}" (${targetPeer.id})`,
      };
    }

    const wake = await wakeLocalSessionForBroker(input);
    if (wake.ok) {
      return wake.forkedSession ? { ok: true, forkedSession: wake.forkedSession } : { ok: true };
    }
    // Peers cannot make keyed forks yet; a thread's fork stays on this node.
    if (wake.reason !== "session_unknown" || input.forkKey) {
      return wake;
    }
    // Cloud sessions mirrored locally under ~/.openscout/hub/sessions/{codex-cloud,managed-agents}/
    // can be addressed directly by session:codex-cloud:<id>, session:managed-agents:<id>,
    // or their raw provider session id without needing a local transcript on disk.
    const rawSelector = input.nativeSessionId.trim();
    const codexCloudRaw = rawSelector.startsWith("codex-cloud:")
      ? rawSelector.slice("codex-cloud:".length).trim()
      : rawSelector;
    const codexCloudMirror = codexCloudRaw ? findCodexCloudMirrorFiles(codexCloudRaw) : null;
    if (codexCloudMirror && cloudProviderAcceptsHarness("codex-cloud", input.harness)) {
      const meta = readCodexCloudSessionMeta(codexCloudMirror.metaPath);
      const origin = meta?.origin === "scout" ? "scout" : "external";
      const endpoint = makeCodexCloudSessionEndpoint({
        sessionId: codexCloudRaw,
        nodeId,
        origin,
        model: meta?.model,
        envId: meta?.environmentId,
      });
      await upsertActorDurably({
        id: endpoint.agentId,
        kind: "agent",
        displayName: meta?.title?.trim() || `Codex Cloud (${codexCloudRaw.slice(0, 8)})`,
        handle: endpoint.agentId,
        labels: ["cloud", "codex-cloud", origin],
        metadata: {
          source: "codex-cloud",
          cloudProvider: "codex-cloud",
          origin,
          cardless: true,
        },
      });
      await persistEndpoint(endpoint);
      return { ok: true };
    }
    const managedRaw = rawSelector.startsWith("managed-agents:")
      ? rawSelector.slice("managed-agents:".length).trim()
      : rawSelector;
    const managedMirror = managedRaw ? findManagedAgentsMirrorFiles(managedRaw) : null;
    if (managedMirror && cloudProviderAcceptsHarness("managed-agents", input.harness)) {
      const meta = readManagedAgentsSessionMeta(managedMirror.metaPath);
      const origin = meta?.origin === "scout" ? "scout" : "external";
      const endpoint = makeManagedAgentsSessionEndpoint({
        sessionId: managedRaw,
        nodeId,
        origin,
      });
      await upsertActorDurably({
        id: endpoint.agentId,
        kind: "agent",
        displayName: meta?.title?.trim() || `Claude Managed Agents (${managedRaw.slice(0, 8)})`,
        handle: endpoint.agentId,
        labels: ["cloud", "managed-agents", origin],
        metadata: {
          source: "managed-agents",
          cloudProvider: "managed-agents",
          origin,
          cardless: true,
        },
      });
      await persistEndpoint(endpoint);
      return { ok: true };
    }
    // T4: this machine's harness store misses — ask trusted reachable peers to
    // wake the session in theirs and adopt the winning peer-owned endpoint.
    const peerWake = await wakeSessionOnPeers({
      localNodeId: nodeId,
      peers: trustedReachableMeshPeers(),
      postJson: (brokerBaseUrl, path, payload) => postMeshPeerJson(
        brokerBaseUrl,
        path,
        payload,
        daemonMeshPeerFetch,
        { timeoutMs: 15_000 },
      ),
      registry: { upsertActor: upsertActorDurably, upsertEndpoint: persistEndpoint },
      log: (message) => console.log(message),
    }, input);
    if (peerWake.ok) {
      return peerWake.forkedSession ? { ok: true, forkedSession: peerWake.forkedSession } : { ok: true };
    }
    const domainFailure = peerWake.failures?.find((failure) => failure.reason !== "peer_unreachable");
    if (domainFailure) {
      const remediationSuffix = domainFailure.remediation ? ` (${domainFailure.remediation})` : "";
      return {
        ok: false,
        reason: domainFailure.reason,
        detail: `[${domainFailure.host}] ${domainFailure.detail ?? domainFailure.reason}${remediationSuffix}`,
        ...(domainFailure.remediation ? { remediation: domainFailure.remediation } : {}),
      };
    }
    return {
      ...wake,
      detail: peerWake.peersTried > 0
        ? `${wake.detail} (this node and ${peerWake.peersTried} mesh peer(s) checked their harness stores)`
        : wake.detail,
    };
  },
  forwardSessionAddressLookup: (input) => {
    const trustedNodeIds = new Set(
      trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? [],
    );
    return forwardSessionAddressLookup({
      localNodeId: nodeId,
      meshId,
      nodes: () => runtime.peek().nodes,
      isTrustedPeer: (node) => trustedNodeIds.has(node.id),
      isReachable: isReachableMeshNode,
      hasAgent: (agentId) => Boolean(runtime.peek().agents[agentId]),
      peerFetch: daemonMeshPeerFetch,
      registry: { upsertActor: upsertActorDurably, upsertEndpoint: persistEndpoint },
      log: (message) => console.log(message),
    }, input);
  },
  resolveRemoteRouteAlias: async (target, caller) => {
    const selector = target.scope?.nodeId?.trim();
    if (!selector) return null;
    const matches = Object.values(runtime.peek().nodes).filter((candidate) =>
      candidate.id === selector || candidate.name === selector || candidate.hostName === selector
    );
    if (matches.length !== 1) {
      throw new BrokerRouteAliasError(
        "ambiguous_alias_scope",
        `host ${selector} is ${matches.length ? "ambiguous" : "unknown"}; use an exact node id`,
        { candidates: matches.map((candidate) => candidate.id) },
      );
    }
    const authority = matches[0]!;
    if (authority.id === nodeId) return null;
    if (authority.meshId !== meshId || !authority.brokerUrl) {
      throw new BrokerRouteAliasError(
        authority.meshId !== meshId ? "not_authorized" : "alias_target_unavailable",
        authority.meshId !== meshId
          ? "alias authority is outside the local owner realm"
          : `authoritative broker ${authority.id} is not reachable`,
      );
    }
    let response: Response;
    const requestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openscout-mesh-id": meshId,
        "x-openscout-forwarded-node-id": nodeId,
      },
      body: JSON.stringify({ alias: target.alias, bindingId: target.bindingId, scope: target.scope, caller }),
      signal: AbortSignal.timeout(30_000),
    };
    try {
      // Signed via the mesh peer client. Alias resolution is served to peers
      // at the remote tier (/v1/mesh/aliases/resolve, §4); pre-trust-cone
      // peers lack that route, so fall back to the legacy local path on 404.
      response = await daemonMeshPeerFetch(authority.brokerUrl, "/v1/mesh/aliases/resolve", requestInit);
      if (response.status === 404) {
        response = await daemonMeshPeerFetch(authority.brokerUrl, "/v1/aliases/resolve", requestInit);
      }
    } catch (error) {
      throw new BrokerRouteAliasError(
        "alias_target_unavailable",
        `failed to reach authoritative broker ${authority.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const result = await response.json().catch(() => ({})) as import("@openscout/protocol").RouteAliasResolveResult & {
      error?: import("@openscout/protocol").RouteAliasDiagnosticCode;
      detail?: string;
    };
    if (!response.ok || !result.resolved || !result.binding || !result.proof) {
      throw new BrokerRouteAliasError(
        result.diagnostic?.code ?? result.error ?? "unknown_alias",
        result.diagnostic?.detail ?? result.detail ?? `alias ${target.alias} did not resolve at ${authority.id}`,
      );
    }
    const targetAgent = runtime.peek().agents[result.binding.target.agentId];
    if (!targetAgent) {
      throw new BrokerRouteAliasError(
        "alias_target_unavailable",
        `alias ${target.alias} resolved at ${authority.id}, but canonical agent ${result.binding.target.agentId} is not visible in this mesh snapshot`,
      );
    }
    return {
      resolution: { kind: "resolved", agent: targetAgent },
      proof: result.proof,
      binding: result.binding,
    };
  },
});
const resolveBrokerDeliveryTargetWithImplicitProjectAgent =
  deliveryRouter.resolveWithImplicitProjectAgent.bind(deliveryRouter);
const resolveInvocationTarget = deliveryRouter.resolveInvocationTarget.bind(deliveryRouter);
const webControl = new BrokerWebControlService({
  brokerControlUrl,
  tailnetWebHosts,
  trustedHosts: webStartTrustedHosts,
  env: process.env,
  availabilityTracker: availabilityLog,
  operatorAttributionKeyFile,
  log: (message, detail) => {
    if (detail === undefined) {
      console.log(message);
    } else {
      console.log(message, detail);
    }
  },
  warn: (message) => console.warn(message),
  error: (message, detail) => {
    if (detail === undefined) {
      console.error(message);
    } else {
      console.error(message, detail);
    }
  },
});
// Scoutbot runs beside the broker on the local socket. scout-web inherits
// this environment, so the flag tells it to leave answering to Scoutbot.
const scoutbotService = new BrokerScoutbotService({
  brokerSocketPath,
  brokerUrl,
  env: process.env,
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message, detail) => {
    if (detail === undefined) console.error(message);
    else console.error(message, detail);
  },
});
const scoutbotProcessEnabled = scoutbotService.enabled();
if (scoutbotProcessEnabled) process.env[SCOUTBOT_PROCESS_ENV] = "managed";
const a2aExposureReader = createCachedA2AExposureReader({ supportDirectory });
const cloudSteerApprovals = new CloudSteerApprovalStore();
const a2aApprovalStore = createBrokerA2AApprovalStore({ supportDirectory });
const a2aService = new BrokerA2AService({
  nodeId,
  brokerUrl,
  runtime,
  knownInvocations,
  activeInvocationTasks: { has: id => localInvocationService.hasExecutingInvocation(id) },
  createId: createRuntimeId,
  acceptInvocation: acceptInvocationDurably,
  dispatchInvocation: dispatchAcceptedInvocation,
  recordFlight: recordFlightDurably,
  exposurePolicyForAgent: (agentId) => a2aExposureReader.forAgent(agentId),
  resolvePostureExecution: (posture, agentId, context) => {
    const snapshot = runtime.peek();
    const agent = snapshot.agents[agentId];
    const endpoints = Object.values(snapshot.endpoints).filter((endpoint) => endpoint.agentId === agentId);
    const capabilities = inspectAgentA2APostureCapabilities({
      agent,
      endpoints,
      sandboxManager,
    });
    return resolveA2APostureExecution(posture, capabilities, {
      inboundScope: context.inboundScope,
      workloadId: context.verifiedWorkloadId,
      operatorApproved: context.operatorApproved,
      approvalId: context.approvalId,
    });
  },
  canEnforcePosture: (posture, agentId) => {
    const snapshot = runtime.peek();
    const agent = snapshot.agents[agentId];
    const endpoints = Object.values(snapshot.endpoints).filter((endpoint) => endpoint.agentId === agentId);
    const capabilities = inspectAgentA2APostureCapabilities({
      agent,
      endpoints,
      sandboxManager,
    });
    return resolveA2APostureExecution(posture, capabilities).enforceable;
  },
  currentFlightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
  isInvocationActive: id => isInvocationDispatchActive(id, false),
  cancelSupersededFlight: (flight, summary) => cancelSupersededFlight(flight.id, summary),
  loadRegisteredLocalAgentBindings,
  sleep,
  error: (message, detail) => {
    if (detail === undefined) {
      console.error(message);
    } else {
      console.error(message, detail);
    }
  },
});
const capabilityMatrixService = new BrokerCapabilityMatrixService({
  nodeId,
  env: process.env,
});
const readBrokerCapabilityMatrixSnapshot = capabilityMatrixService.read.bind(capabilityMatrixService);
const runtimeCatalogService = new BrokerRuntimeCatalogService({ env: process.env });
const readBrokerRuntimeCatalogSnapshot = runtimeCatalogService.read.bind(runtimeCatalogService);
const runtimeCatalogRefreshMs = resolveRuntimeCatalogRefreshMs(process.env);
if (runtimeCatalogRefreshMs > 0) {
  setInterval(() => {
    void runtimeCatalogService.read();
  }, runtimeCatalogRefreshMs).unref();
}
void runtimeCatalogService.read();
let shuttingDown = false;
// Presence observation cadence. The TTL is sized at three missed samples, so a
// dropped sample never flaps an agent out of freshness.
const presenceSampleIntervalMs = Number.parseInt(process.env.OPENSCOUT_PRESENCE_SAMPLE_MS ?? "30000", 10);
const presenceStaleAfterMs = Number.isFinite(presenceSampleIntervalMs) && presenceSampleIntervalMs > 0
  ? Math.max(90_000, presenceSampleIntervalMs * 3)
  : 90_000;
let meshRendezvousPublisher: MeshRendezvousPublisher | null = null;
let a2aDeliveryWorker: BrokerA2ADeliveryWorker | null = null;
let parentWatcher: ReturnType<typeof setInterval> | null = null;
let routeAliasSweepTimer: ReturnType<typeof setInterval> | null = null;
let agentRosterTimer: ReturnType<typeof setInterval> | null = null;
let agentRosterDebounce: ReturnType<typeof setTimeout> | null = null;

function reconcileAgentRoster(reason: string): void {
  if (!agentRosterService) return;
  try {
    const result = agentRosterService.reconcile();
    if (result.assigned.length > 0 || result.freed.length > 0) {
      console.log(
        `[openscout-runtime] agent roster (${reason}): ${result.assigned.length} numbered, ${result.freed.length} freed`,
      );
    }
  } catch (error) {
    console.error(`[openscout-runtime] agent roster reconcile (${reason}) failed:`, error);
  }
}

/** Registry changes number new agents within a couple of seconds, coalesced. */
function scheduleAgentRosterReconcile(): void {
  if (!agentRosterService || agentRosterDebounce || shuttingDown) return;
  agentRosterDebounce = setTimeout(() => {
    agentRosterDebounce = null;
    reconcileAgentRoster("registry");
  }, 2_000);
  agentRosterDebounce.unref?.();
}

type LegacyRelayMessage = {
  id: string;
  ts: number;
  from: string;
  type: "MSG" | "SYS";
  body: string;
  tags?: string[];
  to?: string[];
  channel?: string;
};

// Role passes (the PM's summary): coalesce work changes into one ask to the
// holder, and write its answer to the slot when the pass ends.
const rolePasses = sqliteDisabled ? null : new RolePassService({
  nodeId,
  openDb: () => openRolesControlPlaneDb(),
  work: workLifecycles,
  runtime,
  invocations: () => Object.values(runtime.peek().invocations),
  deliver: (request) => deliveryAcceptanceService.accept(request),
  publish: publishEphemeralRuntimeEvent,
  watch: {
    operatorActorId: "operator",
    sources: {
      records: () => Object.values(runtime.peek().collaborationRecords),
      record: (id) => runtime.collaborationRecord(id),
      invocations: () => Object.values(runtime.peek().invocations),
      endpoints: () => Object.values(runtime.peek().endpoints),
      shows: (since) => showStore.listAll(since),
      transcripts: async () => (await getTailDiscovery(false)).transcripts,
    },
    sessions: readWatchSessions,
    missionProject: (missionId) => {
      const record = runtime.collaborationRecord(missionId);
      const root = record?.metadata?.projectRoot ?? record?.metadata?.cwd;
      return workOrchestrator?.detail(missionId)?.projectPath ?? (typeof root === "string" && root.trim() ? root.trim() : undefined);
    },
  },
  warn: (message, error) => console.warn(message, error ?? ""),
});

/** The sessions a watcher's scope covers, as `scout radar` shows them. */
let readRadarForWatchers: ReturnType<typeof createSessionRadarRead> | undefined;
async function readWatchSessions(scope: { sessionIds: string[] }) {
  if (!scope.sessionIds.length) return [];
  readRadarForWatchers ??= createSessionRadarRead({
    nodeId,
    readEndpoints: () => runtime.peek().endpoints,
    defaultMaxAgeSeconds: () => Math.round(resolveRuntimeLifecycleConfig().inactivityHours * 3_600),
  });
  const reply = await readRadarForWatchers(new URL("http://local/v1/observed-sessions/radar?limit=100"));
  if (reply.status !== 200) return [];
  const ids = new Set(scope.sessionIds);
  return (reply.body as ObservedSessionRadar).sessions
    .filter((row) => ids.has(row.identity.nativeSessionId))
    .map((row) => ({
      session: row.identity.nativeSessionId.slice(0, 8), harness: row.identity.harness, where: row.repoName, branch: row.branch,
      state: row.activity.state, headline: row.headline, blockers: row.blockers ?? [],
    }));
}

function publishEphemeralRuntimeEvent(event: ControlEvent): void {
  controlStreams.streamEphemeralEvent(event);
  publishEphemeralControlEvent(event);
}

runtime.subscribe((event) => {
  controlStreams.streamEvent(event);
  publishControlEvent(event);
  try {
    rolePasses?.noteEvent(event);
  } catch (error) {
    console.warn("[openscout-runtime] role pass scheduling failed", error);
  }
  if (event.kind === "agent.registered" || event.kind === "agent.endpoint.upserted") {
    scheduleAgentRosterReconcile();
  }
  if (event.kind === "collaboration.upserted" && event.payload.record.kind === "work_item") {
    derivedRecords.kick();
  }
});

// Presence: broker-observed, ephemeral, latest-per-agent. Deliberately not on
// the `runtime.subscribe` path above — that pairing writes a durable row for
// every event, and presence must create none. Transitions go straight to the
// in-memory bus and the live SSE clients.
const presenceService = new BrokerPresenceService({
  // Each sample reads this once, in one synchronous pass.
  snapshot: () => runtime.peek(),
  publish: (event) => {
    controlStreams.streamEphemeralEvent(event);
    publishEphemeralControlEvent(event);
  },
  createId: createRuntimeId,
  actorId: nodeId,
  nodeId,
  map: { staleAfterMs: presenceStaleAfterMs },
});
setPresenceSnapshotSource(() => presenceService.snapshotEvents());

const hostKeepAwake = hostKeepAwakeEnabled()
  ? new HostKeepAwake({
    graceMs: hostKeepAwakeGraceMs(),
    log: (message) => console.log(`[openscout-runtime] ${message}`),
  })
  : null;

function samplePresenceSafely(): void {
  try {
    presenceService.sample();
  } catch (error) {
    console.warn("[openscout-runtime] presence sample failed:", error);
  }
  if (!hostKeepAwake || shuttingDown) return;
  try {
    const now = Date.now();
    hostKeepAwake.update(countWorkingLocalAgents(
      presenceService.snapshot(now).beats,
      endpointDirectory(runtime.peek().endpoints),
      nodeId,
      now,
    ));
  } catch (error) {
    console.warn("[openscout-runtime] keep-awake update failed:", error);
  }
}

function startPresenceSampling(): void {
  if (!Number.isFinite(presenceSampleIntervalMs) || presenceSampleIntervalMs <= 0) return;
  // Yield once after both listeners bind so even an unexpectedly expensive
  // initial projection can never delay the broker's health boundary.
  setTimeout(samplePresenceSafely, 0).unref();
  setInterval(samplePresenceSafely, presenceSampleIntervalMs).unref();
}

if (sseKeepAliveIntervalMs > 0) {
  setInterval(() => {
    controlStreams.streamKeepAlive();
  }, sseKeepAliveIntervalMs).unref();
}

let irohBridgeService: IrohBridgeService | undefined;
if (!localAdminKey && !localIrohEntrypoint) {
  try {
    irohBridgeService = await startIrohBridgeServeFromEnv({ brokerUrl });
    localIrohEntrypoint = irohBridgeService?.entrypoint;
    if (irohBridgeService) {
      irohBridgeService.child.on("exit", (code, signal) => {
        if (!shuttingDown) {
          console.warn(`[openscout-runtime] Iroh bridge exited (${code ?? signal ?? "unknown"}); HTTP/Tailscale forwarding remains available`);
        }
      });
    }
  } catch (error) {
    console.warn(`[openscout-runtime] Iroh bridge unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The build fields of this node's record. A field this runtime cannot establish is left out. */
function advertisedNodeBuild(): Pick<NodeDefinition, "version" | "buildSha"> {
  const { version, buildSha } = loadScoutNodeBuild();
  return { ...(version ? { version } : {}), ...(buildSha ? { buildSha } : {}) };
}

const localNode: NodeDefinition = {
  id: nodeId,
  meshId,
  name: nodeName,
  hostName: hostname(),
  advertiseScope,
  brokerUrl,
  webUrl: webControl.url(),
  webHost: localWebHost,
  ...(localIrohEntrypoint ? { meshEntrypoints: [localIrohEntrypoint] } : {}),
  tailnetName,
  ...advertisedNodeBuild(),
  capabilities: [...(routeAliasDatabase ? [SCOUT_COORDINATION_CAPABILITY] : []), RUN_CONTRACT_SCHEMA, WORK_COVERAGE_CAPABILITY, ...(sqliteDisabled ? [] : [WATCH_SETUPS_CAPABILITY]), SCOUT_TASKS_CAPABILITY, SCOUT_COMPLETION_CAPABILITY, REPLY_POINTS_CAPABILITY, "broker", "mesh", "local_runtime", SCOUT_SESSION_INPUT_RECEIPTS_CAPABILITY, SCOUT_SESSION_SEARCH_CAPABILITY, SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY],
  registeredAt: Date.now(),
  lastSeenAt: Date.now(),
};

function currentHostInfo() {
  const supportPaths = resolveOpenScoutSupportPaths();
  const webUrl = webControl.url();
  const webPort = webControl.port();
  const now = Date.now();
  return {
    schemaVersion: 1,
    source: "openscout-runtime",
    updatedAtMs: now,
    nodeId,
    meshId,
    nodeName,
    hostName: hostname(),
    advertiseScope,
    tailnetName,
    brokerUrl,
    webUrl,
    webHost: localWebHost,
    brokerSocketPath,
    supportDirectory: supportPaths.supportDirectory,
    runtimeDirectory: supportPaths.runtimeDirectory,
    ports: {
      broker: port,
      web: webPort,
    },
    services: {
      broker: {
        url: brokerUrl,
        host,
        port,
        socketPath: brokerSocketPath,
      },
      web: {
        url: webUrl,
        host: "127.0.0.1",
        port: webPort,
      },
    },
  };
}

async function writeHostInfo(): Promise<void> {
  const hostInfoPath = resolveOpenScoutSupportPaths().hostInfoPath;
  await mkdir(dirname(hostInfoPath), { recursive: true });
  const temporaryPath = `${hostInfoPath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(currentHostInfo(), null, 2)}\n`, "utf8");
  await rename(temporaryPath, hostInfoPath);
}

const systemActor: ActorIdentity = {
  id: "system",
  kind: "system",
  displayName: "System",
  handle: "system",
  labels: ["runtime"],
  metadata: {
    source: "broker",
  },
};

async function migrateUnqualifiedRelayAgentKeys(): Promise<void> {
  const canonical = await readRelayAgentOverrides();
  await writeRelayAgentOverrides(canonical);
}

const readRelayAgentRegistrySignature = createRelayAgentRegistrySignatureReader({
  resolvePath: () => resolveOpenScoutSupportPaths().relayAgentsRegistryPath,
});

async function syncRegisteredLocalAgentsIfChanged(reason: string): Promise<void> {
  await localAgentSyncService.syncIfChanged(reason);
}

async function bootstrapRegisteredLocalAgents(): Promise<void> {
  await localAgentSyncService.bootstrap();
}

function currentLocalNode(): NodeDefinition {
  return runtime.node(nodeId) ?? localNode;
}

function localNodeWithBindState(node: NodeDefinition, state: MeshBindState): NodeDefinition {
  const httpEntrypoints = state.endpoints.map((url) => ({
    kind: "http" as const,
    url,
    lastSeenAt: Date.now(),
  }));
  const otherEntrypoints = (node.meshEntrypoints ?? []).filter((entrypoint) => entrypoint.kind !== "http");
  return {
    ...node,
    advertiseScope: state.scope,
    brokerUrl: state.brokerUrl,
    meshEntrypoints: [...httpEntrypoints, ...otherEntrypoints],
    lastSeenAt: Date.now(),
  };
}

// These writes can finish without a message or invocation to wake readers.
const dispatchObservers = new Set<() => void>();

async function recordScoutDispatchDurably(
  envelope: ScoutDispatchEnvelope,
  options: {
    invocationId?: string;
    conversationId?: string;
    requesterId?: string;
    id?: string;
    request?: ScoutDispatchRequest;
  } = {},
): Promise<{
  record: ScoutDispatchRecord;
  message: MessageRecord | null;
  entries: BrokerJournalEntry[];
}> {
  const record: ScoutDispatchRecord = {
    id: options.id ?? createRuntimeId("scout-dispatch"),
    invocationId: options.invocationId,
    conversationId: options.conversationId,
    requesterId: options.requesterId,
    ...envelope,
  };

  const dispatchEntries: BrokerJournalEntry[] = [
    // Only the stored copy repeats the request: the caller already has it.
    { kind: "scout.dispatch.record", dispatch: options.request ? { ...record, request: options.request } : record },
  ];

  let syntheticMessage: MessageRecord | null = null;
  if (options.conversationId) {
    syntheticMessage = {
      id: createRuntimeId("msg-scout"),
      conversationId: options.conversationId,
      actorId: SCOUT_DISPATCHER_AGENT_ID,
      originNodeId: nodeId,
      class: "system",
      body: record.detail,
      visibility: "workspace",
      policy: "best_effort",
      createdAt: record.dispatchedAt,
      metadata: {
        scoutDispatch: record,
      },
    };
  }

  return runDurableWrite(async () => {
    const appended = await commitDurableEntries(dispatchEntries, async () => {});
    for (const wake of dispatchObservers) {
      try { wake(); } catch { /* Notification failure cannot reverse a durable dispatch. */ }
    }
    if (!syntheticMessage) {
      return { record, message: null, entries: appended };
    }

    const deliveries = runtime.planMessage(syntheticMessage, { localOnly: true });
    const messageEntries = await commitDurableEntries(
      [
        { kind: "message.record", message: syntheticMessage },
        { kind: "deliveries.record", deliveries },
      ],
      async () => {
        await runtime.commitMessage(syntheticMessage!, deliveries);
      },
    );
    return { record, message: syntheticMessage, entries: [...appended, ...messageEntries] };
  });
}

// One ring per Ready flight. An open operator question or permission from the
// same agent owns the ping instead.
const taskReadyNotifier = new TaskReadyNotifier({
  nodeId,
  hasOpenOperatorRequest: (flight) => {
    const records = runtime.peek().collaborationRecords;
    const permissionId = flight.metadata?.permissionRequestId;
    if (typeof permissionId === "string" && records[permissionId]?.state === "open") return true;
    return Object.values(records).some((record) => record.kind === "question" && record.state === "open"
      && record.nextMoveOwnerId === operatorActorId && record.askedById === flight.targetAgentId);
  },
  notify: (notice) => operatorAttentionService.queueReadyTask({
    ...notice,
    projectRoot: (() => {
      const endpoint = Object.values(runtime.peek().endpoints).find((item) => item.agentId === notice.agentId && (item.projectRoot || item.cwd));
      return endpoint?.projectRoot ?? endpoint?.cwd;
    })(),
    createdAt: Date.now(),
  }),
  workIdFor: (invocation) => workItemStore.workIdForInvocation(invocation),
});
let workOrchestrator: BrokerWorkOrchestrator | undefined;
const flightLifecycleService = new BrokerFlightLifecycleService({
  runtime,
  journal,
  durableStore,
  resolveDeadlines: () => ({
    deadAfterMs: lifecycleInactivityMs(resolveRuntimeLifecycleConfig()),
  }),
  invocationFor: (invocationId) => knownInvocations.get(invocationId),
  updateDeliveryStatus: updateDeliveryStatusDurably,
  updateDeliveryStatusIf: deliveryStore.updateDeliveryStatusIf,
  prepareTaskReady: (previous, flight, invocation) => prepareTaskReady(previous, flight, invocation, {
    operatorActorId, nodeId, now: Date.now(),
  }),
  onFlightRecorded: async (previous, flight, invocation) => {
    // The lifecycle spoke for sessions Scout launched. Never awaited, never throws.
    try {
      void recordScoutFlight({ previous, flight, invocation, nodeId }, onLifecycle)
        .catch(error => { try { console.error("[lifecycle] scout flight failure", error); } catch { /* ignore */ } });
    } catch { /* lifecycle must not touch the flight path */ }
    const threadReceipt = agentThreadReceipt({
      previous, flight, invocation, nodeId, now: Date.now(),
      thread: invocation?.conversationId ? runtime.peek().conversations[invocation.conversationId] : undefined,
    });
    if (threadReceipt && !runtime.peek().messages[threadReceipt.id]) {
      void postConversationMessage(threadReceipt)
        .catch(error => console.error("[openscout-runtime] agent thread receipt failed", error));
    }
    if (isTerminalFlightState(flight.state) && (!previous || !isTerminalFlightState(previous.state))) {
      // Leave the flight writer and the dispatch lease before checking liveness.
      scheduleOwnedWorktreeRetirement(flight.targetAgentId);
    }
    if (!taskReadyEntered(previous, flight)) return;
    taskReadyNotifier.noteFlight(previous, flight, invocation);
    await workItemStore.landReadyWorkItem(flight, invocation);
  },
  prepareWorkPromotion: workItemStore.prepareTerminalWorkPromotion,
  promoteInvocationFlightToWork,
  prepareTerminalReport: (flight, invocation) => prepareTerminalReport(flight, invocation, {
    nodeId, systemActorId: systemActor.id, conversation: (id) => runtime.conversation(id), now: Date.now,
  }),
  deliverTerminalReport: (flightId) => terminalReportDeliveryService.deliver(flightId),
  maybeForwardFlightToAuthority: (flight) => meshForwardingService.maybeForwardFlightToAuthority(flight),
  bootedAt: brokerBootedAt,
  localNodeId: () => nodeId,
  sessionActivity: async () => transcriptActivity((await getTailDiscovery(false)).transcripts),
  isInvocationActive: (invocationId) => flightCompletion(runtime.flightForInvocation(invocationId))?.awaitingFinal === true
    || replyCompletionRecovery.isPending(invocationId)
    || localInvocationService.hasActiveInvocation(invocationId) || externalSessionService.hasPendingInvocation(invocationId),
  onTerminalFlight: async ({ flight, invocation }) => {
    if (invocation) void externalSessionService.forwardResult(invocation, flight)
      .catch((error) => console.error("[openscout-runtime] external result delivery failed", error));
    // `ask --callback`: the asker's sandboxed function, run only on the
    // worker's runtime, once per terminal transition.
    if (invocation) void runTaskCallback({
      flight,
      invocation,
      nodeId,
      targetAgent: runtime.agent(invocation.targetAgentId),
      targetEndpointNodeId: homeEndpointForAgent(runtime.peek(), invocation.targetAgentId)?.nodeId,
    })
      .then((run) => { if (run) for (const line of describeTaskCallbackRun(invocation.id, run)) console.log(line); })
      .catch((error) => console.error("[openscout-runtime] task callback failed", error));
    if (workOrchestrator) {
      void workOrchestrator.onTerminalFlight(flight, invocation)
        .catch((error) => console.error("[openscout-runtime] work orchestrator advance failed", error));
    }
    if (followupQueueService) {
      const endpoint = homeEndpointForAgent(runtime.peek(), flight.targetAgentId);
      const candidates = new Set(
        [endpoint?.sessionId, invocation?.conversationId, flight.id, flight.targetAgentId]
          .filter((value): value is string => typeof value === "string" && value.trim().length > 0),
      );
      for (const candidate of candidates) {
        if (sessionControlLedger?.hasPending(candidate, ["queue"])) {
          void drainSessionControlQueue(candidate)
            .catch((error) => console.error("[openscout-runtime] session control queue drain failed", error));
        }
        if (!followupQueueService.hasQueued(candidate)) continue;
        void drainSessionFollowupQueue(candidate, { onlyIfIdle: false })
          .catch((error) => console.error("[openscout-runtime] followup queue drain failed", error));
      }
    }
    // Role lifecycle (orchestrator post_ask_summary, etc.). Best-effort; never
    // fail the flight record path. Uses a short-lived SQLite connection so we
    // don't hold the projection store lock.
    if (sqliteDisabled) return;
    try {
      const { Database } = await import("bun:sqlite");
      const db = new Database(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 2500;");
        const passNote = rolePasses?.applyTerminalFlight(db as never, flight, invocation);
        if (passNote) console.log(`[openscout-runtime] ${passNote}`);
        const result = applyRoleLifecycleForTerminalFlight(db as never, {
          flight,
          invocation,
        });
        if (result.written > 0) {
          console.log(
            `[openscout-runtime] role lifecycle flight ${flight.id}: wrote ${result.written} mission log entr${result.written === 1 ? "y" : "ies"}`,
          );
        }
        if (result.errors.length > 0) {
          console.warn(
            `[openscout-runtime] role lifecycle flight ${flight.id} errors:`,
            result.errors.join("; "),
          );
        }
      } finally {
        db.close();
      }
    } catch (error) {
      console.warn(
        `[openscout-runtime] role lifecycle flight ${flight.id} failed:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  },
  warn: (message, detail) => {
    if (detail === undefined) {
      console.warn(message);
    } else {
      console.warn(message, detail);
    }
  },
});

async function recordFlightDurably(flight: FlightRecord, eligible?: () => boolean): Promise<void> {
  await flightLifecycleService.recordFlight(flight, eligible);
}

let deliverySweep: Promise<void> | undefined;
function reconcileStaleLocalDeliveries(messageId?: string): Promise<void> {
  // A message must never wait for the historical sweep. Registry changes,
  // startup and the age-based backstop share at most one background pass.
  if (messageId) return flightLifecycleService.reconcileStaleLocalDeliveries(messageId);
  return deliverySweep ??= flightLifecycleService.reconcileStaleLocalDeliveries()
    .finally(() => { deliverySweep = undefined; });
}

async function persistFlight(flight: FlightRecord, eligible?: () => boolean): Promise<void> {
  await recordFlightDurably(flight, eligible);
}

// Phase 3 write collapse: status changes are expressed as patches against the
// invocation's current flight rather than hand-built whole FlightRecords, and
// still funnel through recordFlightDurably so the lifecycle hooks fire.
async function transitionInvocation(
  invocationId: string,
  patch: InvocationStatusPatch,
  eligible?: () => boolean,
): Promise<FlightRecord> {
  const current = runtime.flightForInvocation(invocationId);
  if (!current) {
    // Dispatch persists the initial flight before launching local execution,
    // so a missing flight here is an invariant breach, not a normal state.
    throw new Error(`cannot transition invocation ${invocationId}: no flight recorded`);
  }
  const next = applyInvocationStatusPatch(current, patch);
  await recordFlightDurably(next, eligible);
  // Recording can reject a stale patch after another writer completes/cancels
  // the invocation. Never return the uncommitted proposal to a side-effect caller.
  return runtime.flightForInvocation(invocationId)!;
}

/**
 * Close a flight that is no longer its invocation's current flight: the
 * placeholder a peer handoff leaves behind, for example. The write keeps the
 * invocation's current flight and runs no lifecycle hooks. The placeholder did
 * no work, and the current flight owns the requester's result.
 */
async function cancelSupersededFlight(flightId: string, summary: string): Promise<FlightRecord | null> {
  return durableStore.runWrite(async () => {
    const flight = journal.getFlight(flightId) ?? runtime.peek().flights[flightId];
    const current = flight ? runtime.flightForInvocation(flight.invocationId) : undefined;
    const superseding = supersedingFlight(flight, current);
    if (!flight || !superseding) return null;
    const completedAt = Date.now();
    const cancelled: FlightRecord = { ...flight, state: "cancelled", summary, completedAt,
      metadata: { ...flight.metadata, supersededByFlightId: superseding.id, supersededSettledAt: completedAt } };
    await durableStore.commitEntries({ kind: "flight.record", flight: cancelled, preserveCurrent: true }, async () => {
      await runtime.upsertFlight(cancelled, { preserveCurrent: true });
    });
    return cancelled;
  });
}

/**
 * Durably attach a captured SandboxReceipt to a specific executing flight by
 * ID inside the serialized writer without changing which flight is current.
 */
async function attachSandboxReceiptToFlight(
  flightId: string,
  receipt: SandboxReceipt,
): Promise<void> {
  await durableStore.runWrite(async () => {
    const flight = journal.getFlight(flightId) ?? runtime.peek().flights[flightId];
    if (!flight || flight.metadata?.sandboxReceipt !== undefined) return;
    const enriched: FlightRecord = {
      ...flight,
      metadata: {
        ...(flight.metadata ?? {}),
        sandboxReceipt: receipt,
      },
    };
    await durableStore.commitEntries(
      { kind: "flight.record", flight: enriched, preserveCurrent: true },
      async () => {
        await runtime.upsertFlight(enriched, { preserveCurrent: true });
      },
    );
  });
}

/** Fail a delivery that stayed parked before submission too long, if it is still that park. */
async function expireDeferredDispatch(invocation: InvocationRequest, flight: FlightRecord, detail: string): Promise<boolean> {
  const parkedAt = deferredDispatchCheckedAt(flight);
  if (parkedAt === null) return false;
  const failed: FlightRecord = { ...flight, state: "failed", summary: detail, error: detail, completedAt: Date.now(),
    metadata: { ...flight.metadata, failureStage: "deferred_dispatch_expired" } };
  await recordFlightDurably(failed, () => {
    const current = runtime.flightForInvocation(invocation.id);
    return current?.id === flight.id && deferredDispatchCheckedAt(current) === parkedAt;
  });
  const recorded = runtime.flightForInvocation(invocation.id);
  if (recorded?.id !== flight.id || recorded.state !== "failed" || recorded.metadata?.failureStage !== "deferred_dispatch_expired") return false;
  await postInvocationStatusMessage(invocation, recorded);
  return true;
}

/** Any executor holds this invocation: a local launch, an external session, or reply recovery. */
function isInvocationDispatchActive(invocationId: string, includeQueuedLaunch = true): boolean {
  return flightCompletion(runtime.flightForInvocation(invocationId))?.awaitingFinal === true
    || replyCompletionRecovery.isPending(invocationId)
    || (includeQueuedLaunch ? localInvocationService.hasActiveInvocation(invocationId) : localInvocationService.hasExecutingInvocation(invocationId))
    || externalSessionService.hasPendingInvocation(invocationId);
}

/**
 * A verified tmux observation is a fact about the tmux session. The
 * relay-registry endpoint for the same session gets it too, so clients can map
 * that agent to its transcript. Mirroring writes the record directly: it
 * changes no state, so it must not trigger dispatch recovery, and a failure
 * here must not fail the write that carried the observation.
 */
async function mirrorObservedTmuxSessionToRelayEndpoints(endpoint: AgentEndpoint): Promise<void> {
  if (endpoint.nodeId !== nodeId) return;
  try {
    for (const target of relayEndpointsTakingObservation(endpoint, relayObservationCandidates(runtime.peek().endpoints, endpoint))) {
      await upsertEndpointRecordDurably(target);
    }
  } catch (error) {
    console.warn(
      `[openscout-runtime] could not mirror the observed session of ${endpoint.id} to relay endpoints:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function persistEndpoint(endpoint: AgentEndpoint): Promise<void> {
  await upsertEndpointDurably(endpoint);
  if (startupTrafficGate.snapshot().mutationsAdmitted && (endpoint.state === "idle" || endpoint.state === "active")) {
    dispatchRecoveryService.recoverQueuedFlights({
      reason: "endpoint_online",
      agentId: endpoint.agentId,
    }).catch((error) => {
      console.error("[openscout-runtime] queued dispatch recovery failed:", error);
    });
  }
}

/**
 * Remove rotation-old, unreferenced registry records — retired endpoints, then
 * agents, then actors. The plan comes from the in-memory snapshot; agents and
 * actors get a second, authoritative reference check against SQLite so journal
 * replay lag can never turn into a dangling FK delete.
 */
async function sweepRegistryRetention(): Promise<void> {
  if (registryRetentionOverrideMs === 0) return;
  if (registryRetentionOverrideMs === undefined && retentionDays <= 0) return;
  // The boundary is recomputed per sweep: retention is a rolling window, so
  // each sweep moves the cutoff forward by the time elapsed since the last.
  const cutoff = registryRetentionOverrideMs !== undefined
    ? Date.now() - registryRetentionOverrideMs
    : retentionCutoff(Date.now(), retentionDays);
  // SQLite's actors.created_at is authoritative age evidence for rows
  // journaled before actor upserts carried createdAt.
  let actorCreatedAtById: Map<string, number> | undefined;
  try {
    actorCreatedAtById = sharedControlPlaneStore?.actorCreatedAtById();
  } catch {
    actorCreatedAtById = undefined;
  }
  const staleCutoff = staleRegistrationRetentionMs === undefined
    ? undefined
    : Date.now() - staleRegistrationRetentionMs;
  const hasReference = (kind: "agent" | "actor", id: string): boolean => {
    try {
      const spineRef = kind === "agent"
        ? spineHasAgentReference(spineBridge.kernel.reader, id)
        : spineHasActorReference(spineBridge.kernel.reader, id)
          || spineWorkReferencesActor(spineBridge.kernel.reader, id);
      if (spineRef) return true;
      if (!sharedControlPlaneStore) return false;
      return kind === "agent"
        ? sharedControlPlaneStore.hasAgentReference(id)
        : sharedControlPlaneStore.hasActorReference(id);
    } catch {
      // An unreadable store must fail closed: keep the record.
      return true;
    }
  };

  // Pre-filter durable SQLite references at plan time so historical rows
  // outside the bounded in-memory snapshot never queue thousands of doomed
  // write-time vetoes inside the serialized writer on every sweep.
  const durableReferencedAgentIds = (
    candidateIds: ReadonlyArray<string>,
    { excludeEndpointIds }: { excludeEndpointIds: ReadonlySet<string> },
  ): ReadonlySet<string> => {
    if (candidateIds.length === 0) return new Set();
    try {
      const out = spineReferencedAgentIds(spineBridge.kernel.reader, candidateIds, {
        excludeEndpointRows: excludeEndpointIds,
      });
      if (sharedControlPlaneStore) {
        for (const id of sharedControlPlaneStore.referencedAgentIds(candidateIds, {
          excludeEndpointRows: excludeEndpointIds,
        })) {
          out.add(id);
        }
      }
      return out;
    } catch {
      return new Set(candidateIds);
    }
  };

  const durableReferencedActorIds = (
    candidateIds: ReadonlyArray<string>,
    { excludeAgentIds, excludeEndpointIds }: {
      excludeAgentIds: ReadonlySet<string>;
      excludeEndpointIds: ReadonlySet<string>;
    },
  ): ReadonlySet<string> => {
    if (candidateIds.length === 0) return new Set();
    try {
      const out = spineReferencedActorIds(spineBridge.kernel.reader, candidateIds, {
        excludeAgentRows: excludeAgentIds,
        excludeEndpointRows: excludeEndpointIds,
      });
      if (sharedControlPlaneStore) {
        for (const id of sharedControlPlaneStore.referencedActorIds(candidateIds, {
          excludeAgentRows: excludeAgentIds,
          excludeEndpointRows: excludeEndpointIds,
        })) {
          out.add(id);
        }
      }
      return out;
    } catch {
      return new Set(candidateIds);
    }
  };

  // The created-at read above and the plan each scan the registry once, so
  // they take separate turns.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const plan = registryRetentionPlan(runtime.peek(), {
    nodeId,
    cutoff,
    staleCutoff,
    actorCreatedAtById,
    durableReferencedAgentIds,
    durableReferencedActorIds,
  });
  const total = plan.endpointIds.length + plan.agentIds.length + plan.actorIds.length;
  if (total === 0) return;

  // Guards run inside the serialized durable writer against fresh canonical
  // state — a revival or reference queued ahead of the delete wins, and the
  // SQLite reference check stays an additional veto evaluated in the same
  // write (the projection can lag the journal, so it is a veto, not the sole
  // live-reference authority).
  const evaluator = createRegistryRetentionEvaluator({
    durableActorReferenced: id => hasReference("actor", id),
    nodeId,
    cutoff,
    staleCutoff,
    actorCreatedAtById,
  });

  let failureCount = 0;
  const removed = await applyRegistryRetentionPlan(plan, {
    deleteEndpoint: (endpointId) =>
      deleteEndpointDurably(endpointId, {
        eligible: (snapshot) => evaluator.endpointEligible(snapshot, endpointId),
      }),
    deleteAgent: (agentId) =>
      deleteAgentDurably(agentId, {
        eligible: (snapshot) => {
          const verdict = evaluator.agentEligible(snapshot, agentId);
          if (!verdict.ok) return verdict;
          return hasReference("agent", agentId)
            ? { ok: false, reason: "sqlite-reference" }
            : { ok: true };
        },
      }),
    deleteActor: (actorId) =>
      deleteActorDurably(actorId, {
        eligible: (snapshot) => evaluator.actorEligible(snapshot, actorId),
      }),
  }, {
    batchSize: 50,
    onProgress: (completed, totalCount) => {
      console.log(`[openscout-runtime] registry retention ${completed}/${totalCount}`);
    },
    onPaceAdjust: (newBatchSize) => {
      console.warn(`[openscout-runtime] registry retention batch exceeded 5s — batch size halved to ${newBatchSize}, yielding 250ms between batches`);
    },
    onFailure: (category, id, error) => {
      // First few failures logged individually; the rollup lands in the
      // summary line so a pathological sweep can't flood the log.
      if (failureCount++ < 5) {
        console.warn(`[openscout-runtime] registry retention ${category} delete failed for ${id}:`, error instanceof Error ? error.message : error);
      }
    },
  });
  const skippedCount = removed.skipped.endpoints + removed.skipped.agents + removed.skipped.actors;
  if (removed.endpoints + removed.agents + removed.actors > 0 || skippedCount > 0 || removed.failures > 0) {
    console.log(`[openscout-runtime] registry retention removed ${removed.endpoints} endpoints, ${removed.agents} agents, ${removed.actors} actors (older than ${new Date(cutoff).toISOString()})${skippedCount > 0 ? ` — skipped ${skippedCount} (vetoed at write time)` : ""}${removed.failures > 0 ? ` — ${removed.failures} delete(s) failed` : ""}`);
  }
}

// PRAGMA optimize runs on writer open and close; maintenance refreshes it hourly.
const STATISTICS_REFRESH_INTERVAL_MS = 60 * 60_000;
let lastStatisticsRefreshAt = Date.now();
// Retention steps hold the main thread and the write lock; a step slower than
// this halves its next batch.
// A cold page can double a step, so the budget sits well under a 25 ms pause.
const RETENTION_STEP_BUDGET_MS = 10;
// Most main-thread time one target takes per turn; the next turn continues.
const RETENTION_RUN_BUDGET_MS = 250;
const retentionPaces = new Map<string, StorageChunkPace>();
/** Shared pacing for every budgeted retention target; see StorageChunkPace. */
function retentionPacing(target: string) {
  let pace = retentionPaces.get(target);
  if (!pace) retentionPaces.set(target, pace = new StorageChunkPace());
  return { pace, budgetMs: RETENTION_STEP_BUDGET_MS, maxRunMs: RETENTION_RUN_BUDGET_MS };
}
const storageRetention = new StorageRetentionTelemetry();
// Request-path commits (nonce claims, Spine writes) never pay for a checkpoint.
const walCheckpointer = new SqliteWalCheckpointer({
  paths: [spineDbPath, ...(sharedControlPlaneStore ? [dbPath] : [])],
  setAutoCheckpoint: (pages) => {
    spineBridge.kernel.writer.setWalAutoCheckpoint(pages);
    sharedControlPlaneStore?.setWalAutoCheckpointIfOpen(pages);
  },
  log: (message) => console.warn(`[openscout-runtime] ${message}`),
});
const storageMaintenance = new BrokerStorageMaintenance({
  page: async () => 0,
  // Live commands waiting on durable acceptance go first; each slice defers
  // to them for a bounded time.
  busy: () => commandAdmission.status().pendingCommands > 0,
  compact: async (signal, slice) => {
    signal.throwIfAborted();
    if (shuttingDown) return;
    await attachmentBlobStore?.collect(signal);
    await slice();
    if (retentionDays > 0) {
      const now = Date.now();
      const threadEventsCutoff = retentionCutoff(now, retentionDays);
      let spineThreadEventsPruned = 0;
      try {
        spineThreadEventsPruned = await runStorageSlices({
          total: 5_000, chunk: 500, slice,
          step: (limit) => durableStore.pruneThreadEvents({ cutoff: threadEventsCutoff, maxRows: limit }),
        });
      } catch (error) {
        console.warn("[openscout-runtime] spine thread_event pruning failed:", error);
      }
      await slice();
      if (!sharedControlPlaneStore) {
        if (spineThreadEventsPruned > 0) {
          console.log(`[openscout-runtime] pruned spine thread_event: ${spineThreadEventsPruned} rows`);
        }
        storageRetention.record("thread_events", { examined: spineThreadEventsPruned, deleted: spineThreadEventsPruned });
      } else {
        try {
          const store = sharedControlPlaneStore.get();
          // 5,000 rows a pass, deleted 500 at a time with a slice between, so a
          // big aux table never holds the write lock for one long DELETE.
          const threadEventsPruned = spineThreadEventsPruned + await runStorageSlices({
            total: 5_000, chunk: 500, slice,
            step: (limit) => store.pruneThreadEvents({ cutoff: threadEventsCutoff, maxRows: limit }),
          });
        await slice();
        const activityItemsCutoff = retentionCutoff(now, Math.max(retentionDays, 14));
        const activityItemsPruned = await runStorageSlices({
          total: 5_000, chunk: 500, slice,
          step: (limit) => store.pruneActivityItems({ cutoff: activityItemsCutoff, maxRows: limit }),
        });
        await slice();
        // A terminal job still owns a flight that is parked or deferred
        // (BrokerDispatchRecoveryService), so only a job whose flight is gone
        // or finished is deleted.
        const flights = runtime.peek().flights;
        const dispatchJobsCutoff = retentionCutoff(now, Math.max(retentionDays, 14));
        const dispatchJobsPruned = await runStorageSlices({
          total: 5_000, chunk: 500, slice,
          step: (limit) => store.pruneTerminalInvocationDispatchJobs({
            cutoff: dispatchJobsCutoff,
            maxRows: limit,
            keep: (job) => {
              const flight = flights[job.flightId];
              return Boolean(flight && !isTerminalFlightState(flight.state));
            },
          }),
        });
        if (threadEventsPruned > 0 || activityItemsPruned > 0 || dispatchJobsPruned > 0) {
          console.log(`[openscout-runtime] pruned aux tables: ${threadEventsPruned} thread_events, ${activityItemsPruned} activity_items, ${dispatchJobsPruned} invocation_dispatch_jobs`);
        }
        storageRetention.record("thread_events", { examined: threadEventsPruned, deleted: threadEventsPruned });
        storageRetention.record("activity_items", { examined: activityItemsPruned, deleted: activityItemsPruned });
        storageRetention.record("invocation_dispatch_jobs", { examined: dispatchJobsPruned, deleted: dispatchJobsPruned });
        // Legacy aux tables Spine replaced: aged terminal or undeliverable
        // deliveries, aged terminal invocations, and expired or abandoned
        // session aliases and sessions. Leased and open rows stay.
        const legacyCutoff = retentionCutoff(now, Math.max(retentionDays, 14));
        const legacyPruned: string[] = [];
        for (const table of LEGACY_RETENTION_TABLES) {
          await slice();
          const run = await runBudgetedStorageSlices({
            total: 5_000, chunk: 100, ...retentionPacing(table), slice,
            step: (limit) => store.pruneLegacyRetentionStep({ table, cutoff: legacyCutoff, now, maxRows: limit }),
          });
          storageRetention.record(table, run);
          if (run.deleted > 0) legacyPruned.push(`${run.deleted} ${table}`);
        }
        // The registry copy here. A failed journal import leaves Spine's own
        // registry incomplete, so nothing may be judged missing from it then.
        for (const table of spineBridge.migration.status === "failed" ? [] : AUX_REGISTRY_TABLES) {
          await slice();
          const run = await runBudgetedStorageSlices({
            total: 5_000, chunk: AUX_REGISTRY_MAX_BATCH, ...retentionPacing(table), slice,
            step: (limit) => store.pruneRegistryStep({
              table, cutoff: legacyCutoff, now, maxRows: limit,
              held: (collection, ids) => spineBridge.kernel.reader.presentIds(collection, ids),
            }),
          });
          storageRetention.record(table, run);
          if (run.deleted > 0) legacyPruned.push(`${run.deleted} ${table}`);
        }
        if (legacyPruned.length > 0) {
          console.log(`[openscout-runtime] pruned legacy aux rows: ${legacyPruned.join(", ")}`);
        }
        // Payloads this store duplicates: skip thread_events compaction now that
        // Seam 6/7/8 backfill and reclaim aux thread_events into Spine.
        for (const target of AUX_PAYLOAD_TARGETS) {
          if (target === "thread_events") continue;
          await slice();
          const run = await runBudgetedStorageSlices({
            total: 5_000, chunk: AUX_PAYLOAD_MAX_BATCH, ...retentionPacing(`${target}.payload`), slice,
            step: (limit) => store.compactPayloadStep({
              target, cutoff: threadEventsCutoff, now, maxRows: limit,
              envelopeHeld: (ids) => spineBridge.kernel.reader.acceptanceHolders(ids),
            }),
          });
          storageRetention.record(`${target}.payload`, run);
          if (run.deleted > 0) console.log(`[openscout-runtime] compacted ${run.deleted} duplicated ${target} payloads`);
        }
        } catch (error) {
          if (!signal.aborted) {
            console.warn("[openscout-runtime] aux table pruning skipped:", error);
          }
        }
      }
    }
    await slice();
    if (sharedControlPlaneStore) {
      try {
        // Nonce claims no longer delete expired rows inline; replays older than
        // the skew window are refused by timestamp before the nonce is checked.
        const store = sharedControlPlaneStore.get();
        const nonceCutoff = Date.now() - PEER_AUTH_MAX_SKEW_MS;
        const run = await runBudgetedStorageSlices({
          total: 20_000, chunk: 500, ...retentionPacing("peer_nonces"), slice,
          step: (limit) => {
            const deleted = store.sweepExpiredPeerNonces({ cutoff: nonceCutoff, maxRows: limit });
            return { examined: deleted, deleted };
          },
        });
        storageRetention.record("peer_nonces", run);
      } catch (error) {
        if (!signal.aborted) console.warn("[openscout-runtime] peer nonce sweep skipped:", error);
      }
    }
    await slice();
    if (retentionDays > 0) {
      try {
        // Aged terminal Spine deliveries. Open ones, and ones an open flight
        // or work item still holds, stay. Each gets a `del` log row.
        const cutoff = retentionCutoff(Date.now(), Math.max(retentionDays, 14));
        const run = await runBudgetedStorageSlices({
          total: 5_000, chunk: SPINE_DELIVERY_RETENTION_DEFAULT_BATCH, ...retentionPacing("spine.delivery"), slice,
          step: (limit) => spineBridge.kernel.writer.pruneTerminalDeliveries({ cutoff, limit }),
        });
        storageRetention.record("spine.delivery", run);
        if (run.deleted > 0) console.log(`[openscout-runtime] pruned ${run.deleted} of ${run.examined} aged terminal Spine deliveries`);
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn("[openscout-runtime] Spine delivery retention skipped:", error);
      }
    }
    await slice();
    try {
      // Lossless, so it does not wait for the retention window.
      const run = await runBudgetedStorageSlices({
        total: 5_000, chunk: SPINE_RECEIPT_COMPACTION_MAX_BATCH, ...retentionPacing("spine.invocation.receipt"), slice,
        step: (limit) => spineBridge.kernel.writer.compactInvocationReceipts({ limit }),
      });
      storageRetention.record("spine.invocation.receipt", run);
      if (run.deleted > 0) console.log(`[openscout-runtime] replaced ${run.deleted} duplicated Spine invocation receipts with references`);
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn("[openscout-runtime] Spine receipt compaction skipped:", error);
    }
    await slice();
    try {
      // Also lossless: the record keeps the text, and a digest refuses the same key.
      const { writer } = spineBridge.kernel;
      const bodies = await runBudgetedStorageSlices({
        total: 5_000, chunk: SPINE_BODY_COMPACTION_MAX_BATCH, ...retentionPacing("spine.message.body"), slice,
        step: (limit) => writer.compactMessageBodies({ limit }),
      });
      storageRetention.record("spine.message.body", bodies);
      await slice();
      const keys = await runBudgetedStorageSlices({
        total: 5_000, chunk: SPINE_LOG_KEY_MAX_BATCH, ...retentionPacing("spine.log.key"), slice,
        step: (limit) => writer.compactLogKeys({ limit }),
      });
      storageRetention.record("spine.log.key", keys);
      if (bodies.deleted + keys.deleted > 0) {
        console.log(`[openscout-runtime] removed ${bodies.deleted} second message bodies and shortened ${keys.deleted} log keys in Spine`);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn("[openscout-runtime] Spine body and key compaction skipped:", error);
    }
    await slice();
    const { requestLedgerRetentionMs } = readSpineStatusForHealth().receiptPrune;
    if (requestLedgerRetentionMs > 0) {
      try {
        const run = await requestReceipts.sweepFiles({ cutoff: Date.now() - requestLedgerRetentionMs, limit: 500 });
        storageRetention.record("request-receipts.files", run);
        if (run.deleted > 0) console.log(`[openscout-runtime] deleted ${run.deleted} of ${run.examined} request receipt files past retention`);
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn("[openscout-runtime] request receipt file sweep skipped:", error);
      }
    }
    await slice();
    if (spineLogRetentionDays > 0) {
      try {
        // A change cursor behind the new minimum re-pages from a snapshot.
        const cutoff = retentionCutoff(Date.now(), spineLogRetentionDays);
        const run = await runBudgetedStorageSlices({
          total: 5_000, chunk: SPINE_LOG_RETENTION_DEFAULT_BATCH, ...retentionPacing("spine.log"), slice,
          step: (limit) => spineBridge.kernel.writer.compactLogRetention({ cutoff, limit }),
        });
        storageRetention.record("spine.log", run);
        if (run.deleted > 0) console.log(`[openscout-runtime] compacted ${run.deleted} of ${run.examined} aged Spine log rows`);
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn("[openscout-runtime] Spine log retention skipped:", error);
      }
    }
    await slice();
    if (Date.now() - lastStatisticsRefreshAt >= STATISTICS_REFRESH_INTERVAL_MS) {
      lastStatisticsRefreshAt = Date.now();
      try {
        sharedControlPlaneStore?.get().optimizeStatistics();
        await slice();
        spineBridge.kernel.writer.optimizeStatistics();
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn("[openscout-runtime] planner statistics refresh skipped:", error);
      }
    }
    await slice();
    // Up to 512 freelist pages a pass, 64 at a time. The chunks skip the
    // PASSIVE checkpoint; SQLite's WAL auto-checkpoint folds the pages back.
    await runStorageSlices({
      total: 512, chunk: 64, slice,
      step: (limit) => {
        const reclaimed = sharedControlPlaneStore?.reclaimFreelistIfOpen({ maxPages: limit, checkpointWal: false });
        if (!reclaimed || reclaimed.freelistAfter <= 0) return 0;
        return reclaimed.reclaimedPages;
      },
    });
    await slice();
    try {
      await runStorageSlices({
        total: 512, chunk: 64, slice,
        step: () => spineBridge.kernel.writer.reclaimFreePages(),
      });
      storageRetention.recordDatabase("spine.sqlite", spineBridge.kernel.writer.storageStats());
      const controlPlaneStats = sharedControlPlaneStore?.storageStatsIfOpen();
      if (controlPlaneStats) storageRetention.recordDatabase("control-plane.sqlite", controlPlaneStats);
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn("[openscout-runtime] Spine page reclamation skipped:", error);
    }
    await slice();
    try {
      const supportPaths = resolveOpenScoutSupportPaths();
      rotateLogsInDirectory(join(supportPaths.logsDirectory, "web"), { copyTruncate: true });
      await slice();
      rotateLogsInDirectory(join(supportPaths.logsDirectory, "scoutbot"), { copyTruncate: true });
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn("[openscout-runtime] log rotation skipped:", error);
    }
    await slice();
    try {
      const activeAgentIds = new Set<string>();
      for (const endpoint of Object.values(runtime.peek().endpoints)) {
        if (endpoint.state === "offline" || endpoint.metadata?.staleLocalRegistration === true) continue;
        activeAgentIds.add(endpoint.agentId);
        if (endpoint.sessionId) activeAgentIds.add(endpoint.sessionId);
        for (const id of [endpoint.metadata?.threadId, endpoint.metadata?.externalSessionId]) {
          if (typeof id === "string" && id) activeAgentIds.add(id);
        }
      }
      const pullback = await stateStorageBudget.enforce({
        signal,
        activeAgentIds,
      });
      if (pullback && pullback.reclaimedBytes > 0) {
        console.log(
          `[openscout-runtime] state storage pullback reclaimed ${formatStorageBytes(pullback.reclaimedBytes)} `
          + `(${pullback.compressedItems.length} zipped, ${pullback.removedItems.length} evicted; `
          + `${formatStorageBytes(pullback.afterTotalBytes)} remaining)`,
        );
      }
    } catch (error) {
      if (!signal.aborted) {
        console.warn("[openscout-runtime] state storage budget pullback skipped:", error);
      }
    }
  },
  onError: error => console.error("[openscout-runtime] storage maintenance deferred; working records retained:", error),
});

// One resident-worker budget covers the tmux and stdio owners. A sweep
// stops processes, not registrations; dispatch retains the wake path.
const oneOffWorkerTtlMs = cardlessSessionIdleTtlMs > 0
  ? cardlessSessionIdleTtlMs : DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS;
const namedWorkerTtlMs = relayAgentIdleTtlMs > 0
  ? relayAgentIdleTtlMs : DEFAULT_RELAY_AGENT_SESSION_IDLE_TTL_MS;
const configuredIdleCap = Number(process.env.OPENSCOUT_MAX_IDLE_WORKERS?.trim() || DEFAULT_MAX_IDLE_WORKERS);
const maxIdleWorkers = Number.isSafeInteger(configuredIdleCap) && configuredIdleCap >= 0
  ? configuredIdleCap : DEFAULT_MAX_IDLE_WORKERS;
const localOneOffTmuxEndpoints = () => Object.values(runtime.peek().endpoints)
  .filter((endpoint) => endpoint.nodeId === nodeId && endpoint.transport === "tmux"
    && isOneOffReaperEndpoint(endpoint));
const tmuxNameForReaper = (endpoint: AgentEndpoint) => endpoint.metadata?.tmuxSession ?? endpoint.sessionId;
const turnReaderForTmuxSession = (name: string) => workerTurnReader(Object.values(runtime.peek().endpoints)
  .find((endpoint) => endpoint.nodeId === nodeId && endpoint.transport === "tmux"
    && tmuxNameForReaper(endpoint) === name && workerTurnReader(endpoint.harness))?.harness);
const markEndpointsSleptOffline = async (endpoints: AgentEndpoint[], sleepReason = "idle_worker"): Promise<void> => {
  const sleptAt = Date.now();
  for (const endpoint of endpoints) {
    const latest = runtime.peek().endpoints[endpoint.id] ?? endpoint;
    if (latest.nodeId !== nodeId || latest.state === "offline" || latest.state === "stopped") continue;
    await persistEndpoint({
      ...latest,
      state: "offline",
      metadata: {
        ...(latest.metadata ?? {}),
        sleepReason,
        sleptAt,
      },
    });
  }
};
const relayAgentReaper = new RelayAgentSessionReaper({
  maxIdleWorkers,
  ttlForSession: (name) => localOneOffTmuxEndpoints().some((endpoint) => tmuxNameForReaper(endpoint) === name)
    ? oneOffWorkerTtlMs : namedWorkerTtlMs,
  listStdioWorkers: () => idleStdioWorkers({
    snapshot: () => runtime.peek(), nodeId, now: Date.now(),
    oneOffTtlMs: oneOffWorkerTtlMs, relayTtlMs: namedWorkerTtlMs, owner: idleLocalStdioWorker,
    onSlept: (endpoints) => markEndpointsSleptOffline(endpoints, "idle_worker"),
  }),
  snapshot: () => runtime.peek(),
  listTmuxSessions: async () => {
    const [probe, launched] = await Promise.all([
      tmuxSessionsProbe.for({}).fresh({ maxAgeMs: 0 }),
      listScoutLaunchedTmuxActivity(),
    ]);
    if (probe.status !== "fresh" || probe.error) throw new Error("tmux activity is not fresh");
    return (probe.value ?? []).map((session) => ({
      name: session.name,
      attached: session.attached,
      createdAtMs: session.createdAt ? session.createdAt * 1_000 : null,
      // A harness that reports its own turn answers through `readTurn`. Its
      // window clock moves with idle redraws, so it says nothing.
      activityAtMs: Math.max(session.activityAt ? session.activityAt * 1_000 : 0,
        turnReaderForTmuxSession(session.name) ? 0 : launched.get(session.name) ?? 0) || null,
      launchedByScout: launched.has(session.name),
    }));
  },
  readTurn: async (name) => await turnReaderForTmuxSession(name)?.(name) ?? null,
  closeSilentTurns: (input) => flightLifecycleService.closeSilentTurns(input),
  listSessionOwners: async () => {
    const owners = await listRelayAgentTmuxSessionOwners();
    for (const endpoint of localOneOffTmuxEndpoints()) {
      const name = tmuxNameForReaper(endpoint);
      if (typeof name !== "string") continue;
      // A lease can also name a one-off pane. Do not stop it if its transport
      // can't recreate the pane around the exact native session.
      if (!canResumeOneOffTmuxWorker(endpoint)) owners.delete(name);
      else owners.set(name, endpoint.agentId);
    }
    return owners;
  },
  killSession: async (sessionName) => {
    await sleepLocalAgentSession(sessionName);
    const matching = Object.values(runtime.peek().endpoints).filter((endpoint) =>
      endpoint.nodeId === nodeId
      && endpoint.transport === "tmux"
      && tmuxNameForReaper(endpoint) === sessionName,
    );
    await markEndpointsSleptOffline(matching, "idle_worker");
  },
  reconcileLeases: ({ liveSessionNames, owners }) => {
    reconcileRelayAgentProcessLeases({ liveSessionNames, owners });
  },
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
});

const fieldInactivitySweepIntervalMs = Number.parseInt(
  process.env.OPENSCOUT_FIELD_INACTIVITY_SWEEP_INTERVAL_MS ?? String(DEFAULT_FIELD_INACTIVITY_SWEEP_INTERVAL_MS),
  10,
);
const fieldInactivityReaper = new FieldInactivityReaper({
  nodeId,
  snapshot: () => runtime.peek(),
  exemptAgentIds: () => new Set([
    ...nodeLocalProductAgentIds,
    ...configuredCoreAgentIds,
    operatorActorId,
    systemActor.id,
  ]),
  attachedTmuxSessions: async () => {
    const probe = await tmuxSessionsProbe.for({}).fresh({ maxAgeMs: 15_000 }).catch(() => null);
    if (!probe || probe.error || !probe.value) return new Set<string>();
    return new Set(probe.value.filter((session) => session.attached > 0).map((session) => session.name));
  },
  actorCreatedAtById: () => {
    try {
      return sharedControlPlaneStore?.actorCreatedAtById();
    } catch {
      return undefined;
    }
  },
  isEndpointLive: (endpoint) =>
    endpoint.state !== "offline"
    && endpoint.state !== "stopped"
    && (endpoint.metadata?.placement === "attached" || endpoint.metadata?.placement === "foreground")
    && isLocalAgentEndpointAlive(endpoint),
  markAgentDormant: async (agentId, inactiveAt, cutoff) => {
    const current = runtime.peek();
    const agent = current.agents[agentId];
    if (!agent || !isAgentOnActiveField(agent)) return false;
    if (Object.values(current.flights).some((flight) => activeFlightForAgent(flight, agentId))) return false;
    const endpoints = Object.values(current.endpoints).filter((ep) => ep.agentId === agentId && ep.nodeId === nodeId);
    const latest = Math.max(
      trueMetadataActivityAt(agent.metadata, { now: inactiveAt }),
      lastAgentFlightActivity(current, agentId),
      ...endpoints.map((ep) => trueMetadataActivityAt(ep.metadata, { now: inactiveAt })),
    );
    if (latest > cutoff) return false;
    for (const endpoint of endpoints) {
      if (endpoint.state !== "offline" && endpoint.state !== "stopped") {
        await shutdownLocalSessionEndpoint(endpoint).catch(() => {});
      }
      await persistEndpoint({
        ...endpoint,
        state: "offline",
        metadata: {
          ...(endpoint.metadata ?? {}),
          inactiveAt,
        },
      });
    }
    await upsertAgentDurably({
      ...agent,
      metadata: {
        ...(agent.metadata ?? {}),
        inactiveAt,
      },
    });
    return true;
  },
  retireOneTimeAgent: async (agentId, retiredAt, cutoff) => {
    const current = runtime.peek();
    const agent = current.agents[agentId];
    if (!agent || !isAgentOnActiveField(agent)) return false;
    if (Object.values(current.flights).some((flight) => activeFlightForAgent(flight, agentId))) return false;
    const endpoints = Object.values(current.endpoints).filter((ep) => ep.agentId === agentId && ep.nodeId === nodeId);
    const latest = Math.max(
      trueMetadataActivityAt(agent.metadata, { now: retiredAt }),
      lastAgentFlightActivity(current, agentId),
      ...endpoints.map((ep) => trueMetadataActivityAt(ep.metadata, { now: retiredAt })),
    );
    if (latest > cutoff) return false;
    for (const endpoint of endpoints) {
      if (endpoint.state !== "offline" && endpoint.state !== "stopped") {
        await shutdownLocalSessionEndpoint(endpoint).catch(() => {});
      }
      await persistEndpoint({
        ...endpoint,
        state: "stopped",
        metadata: {
          ...(endpoint.metadata ?? {}),
          retiredFromFleet: true,
          retiredAt,
        },
      });
    }
    await upsertAgentDurably({
      ...agent,
      metadata: {
        ...(agent.metadata ?? {}),
        retiredFromFleet: true,
        retiredAt,
      },
    });
    return true;
  },
  stopCardlessEndpoint: async (endpointId, inactiveAt, cutoff) => {
    const current = runtime.peek();
    const endpoint = current.endpoints[endpointId];
    if (!endpoint || !isEndpointOnActiveField(endpoint)) return false;
    if (Object.values(current.flights).some((flight) => activeFlightForAgent(flight, endpoint.agentId))) return false;
    const latest = Math.max(
      trueMetadataActivityAt(endpoint.metadata, { now: inactiveAt }),
      lastAgentFlightActivity(current, endpoint.agentId),
    );
    if (latest > cutoff) return false;
    if (endpoint.state !== "offline" && endpoint.state !== "stopped") {
      await shutdownLocalSessionEndpoint(endpoint).catch(() => {});
    }
    await persistEndpoint({
      ...endpoint,
      state: "stopped",
      metadata: {
        ...(endpoint.metadata ?? {}),
        inactiveAt,
      },
    });
    return true;
  },
  markRelayOverridesInactive: (agentIds, inactiveAt) => markRelayAgentOverridesInactive(agentIds, inactiveAt),
  pruneOneTimeCards: async ({ now, maxAgeMs, excludeAgentIds }) => {
    await pruneOneTimeLocalAgentCards({ now, maxAgeMs, excludeAgentIds: [...excludeAgentIds] });
  },
  pruneDormantOverrides: (input) => pruneDormantRelayAgentOverrides(input),
  onMutated: () => scheduleAgentRosterReconcile(),
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
});

const managedSessionService = new BrokerManagedSessionService({
  nodeId,
  runtime,
  createId: createRuntimeId,
  isInactiveLocalAgent,
  upsertAgent: upsertAgentDurably,
  persistEndpoint,
  findPairingSession,
  getPairingSessionSnapshot,
  ensurePairingSessionForCodexThread,
  shutdownLocalSessionEndpoint,
  log: (message) => console.log(message),
});

const managedSessionHttpService = new BrokerManagedSessionHttpService({
  startRexSession: (input) => managedSessionService.startRexSession(input),
  nodeId,
  runtimeSnapshot: () => runtime.peek(),
  processCwd: () => process.cwd(),
  listPairingSessions,
  attachManagedPairingSession: (input) => managedSessionService.attachManagedPairingSession(input),
  detachManagedPairingSession: (input) => managedSessionService.detachManagedPairingSession(input),
  attachManagedLocalSession: (input) => managedSessionService.attachManagedLocalSession(input),
  detachManagedLocalSession: (input) => managedSessionService.detachManagedLocalSession(input),
  ensureLocalSessionEndpointOnline: async endpoint => {
    if (!isLocalAgentEndpointAlive(endpoint)) await macHostLaunchAdmission?.reserve();
    return ensureLocalSessionEndpointOnline(endpoint);
  },
  persistEndpoint,
});

const localEndpointResolver = new BrokerLocalEndpointResolver({
  nodeId,
  runtime,
  isLocalAgentEndpointAlive,
  isLocalAgentEndpointAliveAsync,
  ensureLocalSessionEndpointOnline,
  observeLocalEndpointSession: observeLocalAgentEndpointSession,
  // The resolver restarts a session on one answer, so the answer is confirmed.
  probeInPlace: (probe) => probeInPlaceConfirmed(probe),
  ensureLocalAgentBindingOnline,
  createIsolatedAgentEndpoint: createIsolatedAgentEndpointForInvocation,
  upsertActor: upsertActorDurably,
  upsertAgent: upsertAgentDurably,
  persistEndpoint,
});

const messageService = new BrokerMessageService({
  invocationsForReply: id => durableStore.invocationsForRef("message:" + id),
  durableReplies: (conversation, request) => journal.repliesTo(conversation, request),
  nodeId,
  systemActorId: systemActor.id,
  runtime,
  mesh: meshForwardingService,
  createId: createRuntimeId,
  recordMessage: recordMessageDurably,
  applyProjectedEntries,
  reconcileStaleLocalDeliveries,
  persistFlight,
  persistAcceptedReply: (invocation, receipt, eligible) => runDurableWrite(async () => {
    if (!eligible()) return;
    const current = runtime.flightForInvocation(invocation.id);
    if (!current || !isWorkingFlightState(current.state)
      || !isFinalReplyForInvocation(receipt.message, invocation)
      || !externalSessionService.authorizesReplyCompletion(invocation, receipt.message)) return;
    if (current.metadata?.acceptedReply !== undefined) return;
    // Store only the authority acknowledgement, not a local message or delivery.
    // Its exact reply survives a subsequent completion-write failure/restart.
    const flight = { ...current, metadata: { ...current.metadata, acceptedReply: receipt } };
    await commitDurableEntries({ kind: "flight.record", flight }, async () => { await runtime.upsertFlight(flight); });
  }),
  completionCurrentFlight: id => journal.getCurrentFlightForInvocation(id),
  completionFlight: id => journal.getFlight(id),
  authorizeReplyCompletion: (invocation, reply): boolean => externalSessionService.authorizesReplyCompletion(invocation, reply),
  activeLocalEndpointForAgent: (agentId) => localEndpointResolver.activeLocalEndpointForAgent(agentId),
});

// Without retained SQLite coverage, absence in the hot journal is not proof
// that a blob is orphaned. Refuse this optional capability before any write.
if (process.env.OPENSCOUT_ATTACHMENTS_DISABLED !== "1" && !sqliteDisabled) {
  try {
    const store = new AttachmentBlobStore({
      supportDirectory,
      ...(process.env.OPENSCOUT_ATTACHMENT_STORE_MAX_BYTES ? { maxBytes: Number(process.env.OPENSCOUT_ATTACHMENT_STORE_MAX_BYTES) } : {}),
      references: async (candidates, signal) => {
        if (!candidates.size) return new Set();
        const found = await markAttachmentReferences(candidates,
          [iterateMessageRecordsAsync(runtime.peek().messages, { signal })], id => Boolean(runtime.conversation(id)), signal);
        if (!sqliteDisabled && sharedControlPlaneStore) {
          for (const hash of sharedControlPlaneStore.get().referencedAttachmentHashes(candidates)) found.add(hash);
        }
        for (const hash of spineReferencedAttachmentHashes(spineBridge.kernel.reader, candidates)) {
          found.add(hash);
        }
        return found;
      },
    });
    attachmentBlobStore = store;
    attachmentService = new BrokerAttachmentService({
      nodeId, store, operatorActorId,
      operatorReturnAddress: message => buildBrokerReturnAddressForActor(runtime.peek(), message.actorId, { conversationId: message.conversationId, replyToMessageId: message.id }),
      conversation: id => runtime.conversation(id),
      authorizeActor: principal => {
        // Mesh host reads never inherit this broker's local operator privileges.
        if (principal.actorId === operatorActorId) {
          return principal.nodeId === nodeId
            && (principal.attribution === undefined || principal.attribution.source === "local-admin" || principal.attribution.source === "system");
        }
        const agent = runtime.agent(principal.actorId);
        if (agent) return agent.authorityNodeId === principal.nodeId;
        const endpoints = Object.values(runtime.peek().endpoints).filter(e => e.agentId === principal.actorId);
        if (endpoints.length) return endpoints.some(e => e.nodeId === principal.nodeId && e.state !== "stopped");
        return principal.nodeId === nodeId && Boolean(runtime.peek().actors[principal.actorId]);
      },
      message: readDurableMessage,
      post: message => postConversationMessage(message),
    });
  } catch {
    console.warn("[openscout-runtime] attachments unavailable: invalid blob-store configuration");
  }
}

const replyCompletionRecovery = new BrokerReplyCompletionRecovery({
  flights: function* () {
    for (const flight of Object.values(runtime.peek().flights)) {
      if (isWorkingFlightState(flight.state)) yield flight;
    }
  },
  invocation: (id) => knownInvocations.get(id),
  recoverReply: (invocation) => messageService.recoverInvocationReply(invocation),
  warn: (id, error) => console.warn(`[openscout-runtime] accepted reply recovery held ${id}:`, error),
});

const hostWorkloadPolicy = loadHostWorkloadPolicy();

const externalSessionService = new BrokerExternalSessionService({
  nodeId,
  replyTask: input => taskService.reply(input),
  hostWorkloadPolicy,
  warn: (message) => console.warn(message),
  connections: () => externalSessionConnections(process.env),
  transport: (connection) => devinSessionTransport(connection),
  endpoints: selector => endpointCandidates(runtime.peek().endpoints, selector),
  agent: (id) => runtime.agent(id),
  actor: (id) => runtime.actor(id),
  persistActor: upsertActorDurably,
  visitDeliveries: (visitor) => journal.visitDeliveries(visitor),
  invocations: () => knownInvocations.listRelevantForRecovery(),
  persistEndpoint,
  delivery: (id) => journal.getDelivery(id),
  recordDelivery: async (delivery) => {
    await recordDeliveryDurably(delivery);
    if (delivery.transport === "mcp_poll" && delivery.status === "accepted") {
      // The hint carries ids, not content: keep the mailbox body off the control stream.
      const { mailboxBody: _body, ...metadata } = delivery.metadata ?? {};
      controlStreams.streamEvent({
        id: createRuntimeId("evt"), kind: "delivery.state.changed", ts: Date.now(),
        actorId: "system", nodeId, payload: { delivery: { ...delivery, metadata }, previousStatus: undefined },
      });
    }
  },
  mutateDelivery: deliveryStore.mutateDelivery,
  invocation: (id) => knownInvocations.get(id),
  flight: (id) => runtime.flightForInvocation(id),
  recordFlight: recordFlightDurably,
  postMessage: postConversationMessage,
});

function resolveLocalEndpointForFlight(
  invocation: InvocationRequest,
  flight: FlightRecord,
): AgentEndpoint | undefined {
  const endpoints = Object.values(runtime.peek().endpoints).filter((item) => item.nodeId === nodeId);
  const sessionId = flightSessionTrace(flight).at(-1)?.sessionId ?? invocation.execution?.targetSessionId;
  if (sessionId) {
    const exact = endpoints.find((item) => item.agentId === invocation.targetAgentId && item.sessionId === sessionId);
    if (exact) return exact;
    const bySession = endpoints.find((item) => item.sessionId === sessionId || endpointMatchesTargetSession(item, sessionId));
    if (bySession) return bySession;
  }
  const dispatchAck = flight.metadata?.dispatchAck as { endpointId?: unknown } | undefined;
  if (typeof dispatchAck?.endpointId === "string" && dispatchAck.endpointId.trim()) {
    const byEndpointId = endpoints.find((item) => item.id === dispatchAck.endpointId);
    if (byEndpointId) return byEndpointId;
  }
  return endpoints.find((item) => item.agentId === invocation.targetAgentId);
}

async function interruptFlightSessionDetailed(
  invocation: InvocationRequest,
  flight: FlightRecord,
  options: { force?: boolean; reason?: string; attribution?: ScoutAttribution } = {},
): Promise<TurnActuationResult> {
  const endpoint = resolveLocalEndpointForFlight(invocation, flight);
  const hasTrackedController = activeTurnTracker.hasActive({
    flightId: flight.id,
    invocationId: invocation.id,
    endpointId: endpoint?.id,
    sessionId: endpoint?.sessionId,
  });
  if (!endpoint) {
    if (hasTrackedController) {
      const { aborted } = activeTurnTracker.abortMatching(
        { flightId: flight.id, invocationId: invocation.id },
        options.reason,
      );
      if (aborted) {
        const result: TurnActuationResult = {
          ok: true,
          acted: true,
          method: "abort_controller",
          transport: null,
          detail: "Aborted in-flight turn controller.",
        };
        recordFlightInterruptReceipt(flight.id, result);
        return result;
      }
    }
    const result: TurnActuationResult = {
      ok: false,
      acted: false,
      method: null,
      transport: null,
      reason: "endpoint_not_found",
      detail: `No local endpoint found for flight ${flight.id}.`,
    };
    recordFlightInterruptReceipt(flight.id, result);
    return result;
  }
  if ((flight.state === "queued" || flight.state === "waking") && !hasTrackedController) {
    const result: TurnActuationResult = {
      ok: false,
      acted: false,
      method: null,
      transport: endpoint.transport ?? null,
      reason: "not_started",
      detail: `Flight ${flight.id} is ${flight.state} and has not started a local turn.`,
    };
    recordFlightInterruptReceipt(flight.id, result);
    return result;
  }
  const result = await interruptEndpointTurn(
    endpoint,
    {
      flightId: flight.id,
      invocationId: invocation.id,
      ...(options.force ? { force: true } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
    },
    brokerTurnActuatorDeps(options.attribution),
  );
  recordFlightInterruptReceipt(flight.id, result);
  return result;
}

async function interruptFlightSession(
  invocation: InvocationRequest,
  flight: FlightRecord,
  options: { force?: boolean; reason?: string; attribution?: ScoutAttribution } = {},
): Promise<boolean> {
  const result = await interruptFlightSessionDetailed(invocation, flight, options);
  return result.ok && result.acted;
}

async function cancelBoardFlight(flightId: string, reason: string): Promise<void> {
  const flight = journal.getFlight(flightId);
  if (!flight || isTerminalFlightState(flight.state)) return;
  const invocation = knownInvocations.get(flight.invocationId);
  if (!invocation || invocation.metadata?.source !== VERCEL_BOARD_ADAPTER_ID) return;
  const stillThisFlight = () => {
    const current = journal.getCurrentFlightForInvocation(invocation.id);
    return Boolean(current?.id === flight.id && !isTerminalFlightState(current.state) && !current.metadata?.taskFinalReplyMessageId);
  };
  await persistFlight({
    ...flight, state: "cancelled", completedAt: Date.now(), error: reason,
    summary: "Board moved on; Scout cancelled this run. The worktree was kept.",
    metadata: { ...flight.metadata, vercelBoardClaimLost: true },
  }, stillThisFlight);
  const current = journal.getCurrentFlightForInvocation(invocation.id);
  if (current?.id === flight.id && current.state === "cancelled" && current.metadata?.vercelBoardClaimLost === true) {
    await interruptFlightSession(invocation, flight);
  }
}

// The Vercel Board adapter. It runs every connection this host made; the
// credential and claim tokens never leave this host.
// Scout Hub: mirror cloud sessions sealed to this runtime. Idle until `scout hub init`.
const hubCollector = process.env.OPENSCOUT_HUB_COLLECTOR === "0"
  ? null
  : new HubCollectorService({ log: (message) => console.warn(message) });
// Claude Managed Agents: pull recent sessions with an API key. Idle until
// `scout hub connect managed-agents`.
const managedAgentsPuller = process.env.OPENSCOUT_HUB_MANAGED_AGENTS === "0"
  ? null
  : new ManagedAgentsPuller({ log: (message) => console.warn(message) });
// OpenAI Codex Cloud: pull cloud tasks via `codex cloud list --json`. Idle until
// `scout hub connect codex-cloud`.
const codexCloudPuller = process.env.OPENSCOUT_HUB_CODEX_CLOUD === "0"
  ? null
  : new CodexCloudPuller({ log: (message) => console.warn(message) });
const vercelBoardService = routeAliasDatabase ? new BrokerVercelBoardService({
  nodeId,
  operatorId: operatorActorId,
  database: routeAliasDatabase,
  connectionsDirectory: join(controlHome, "vercel-board"),
  agentOwner: agentId => agentOwnerId(runtime.agent(agentId), { localNodeId: nodeId, operatorId: operatorActorId }),
  recordWork: (record, options) => recordCollaborationDurably(record, options),
  work: id => runtime.collaborationRecord(id),
  workItems: () => Object.values(runtime.peek().collaborationRecords).filter((record): record is WorkItemRecord => record.kind === "work_item"),
  persistActor: upsertActorDurably,
  placeWorkChange: (before, after, context) => placeRuntimeChange(workLifecycleRegistry.forRecord(before), before, after, context) as never,
  deliver: request => deliveryAcceptanceService.accept(request),
  deliveryReceipt: (requestId, { close }) => deliveryAcceptanceService.deliveryReceipt(operatorActorId, requestId, close
    ? { code: "superseded", message: "The operator named a lead again before this ran.", evidence: "closed_before_acceptance" } : undefined),
  flight: id => journal.getFlight(id),
  cancelFlight: cancelBoardFlight,
  // One room per followed channel: merge the roster, never drop anyone already in it.
  ensureRoom: async (room) => {
    await durableRecords.updateConversation(room.id, current => {
      if (!current) return room;
      const participantIds = [...new Set([...current.participantIds, ...room.participantIds])];
      if (participantIds.length === current.participantIds.length) return undefined;
      return { ...current, participantIds };
    });
  },
  // Live only, beside asks and flights. The mirror's task events are the record.
  publish: (event) => {
    controlStreams.streamEphemeralEvent(event);
    publishEphemeralControlEvent(event);
  },
  createId: () => createRuntimeId("evt"),
  localAgents: () => selectActiveVercelBoardLocalAgents(runtime.peek(), nodeId),
  // The same resolution and admission a `scout ask --to <agent>` gets, so a role names an agent the runtime can reach.
  agentRoute: agentId => {
    const snapshot = runtime.peek();
    return vercelBoardAgentRoute(agentId, {
      agent: id => snapshot.agents[id],
      resolveLabel: label => deliveryRouter.resolveTarget({ target: { kind: "agent_label", label } }),
      unavailable: agent => unavailableTargetService.describe(snapshot, agent),
    });
  },
  warn: (message, error) => console.warn(`[openscout-runtime] ${message}`, error ?? ""),
}) : undefined;

const boardStoreProvider = routeAliasDatabase ? new BoardStoreProviderService({
  nodeId,
  operatorPrincipal: operatorActorId,
  database: routeAliasDatabase,
  stateDirectory: join(controlHome, "board-store"),
  remoteBoards: vercelBoardService,
  localAgents: () => selectActiveVercelBoardLocalAgents(runtime.peek(), nodeId),
}) : undefined;

const shareCustodyService = routeAliasDatabase ? new ShareCustodyService({
  hostNodeId: nodeId,
  database: routeAliasDatabase,
  meshAccessStore: meshAccessStore ?? undefined,
  isProtectedIngressEnforced: scopedAccessAvailable,
}) : undefined;

const followupQueueService = routeAliasDatabase ? new SessionFollowupQueueService({
  hostNodeId: nodeId,
  database: routeAliasDatabase,
  currentAuthGeneration: () => shareCustodyService?.currentAuthGeneration() ?? 1,
}) : undefined;

const sessionControlLedger = routeAliasDatabase
  ? new SessionControlLedger(routeAliasDatabase, {
      onPendingChange: (sessionId, hasPending) => syncControlSignalMarker(sessionId, hasPending),
    })
  : undefined;
if (sessionControlLedger) {
  const reconciled = sessionControlLedger.reconcileAfterRestart();
  if (reconciled.markedUncertain > 0 || reconciled.releasedClaims > 0) {
    console.log(
      `[openscout-runtime] session control ledger reconciled: uncertain=${reconciled.markedUncertain} releasedClaims=${reconciled.releasedClaims}`,
    );
  }
}

const drainingFollowupSessions = new Set<string>();
const drainingControlSessions = new Set<string>();

observeLifecycle((event) => {
  const observation = lifecycleObservation(event);
  if (!observation || observation.state !== "idle") return;
  const sid = observation.sessionId;
  if (sessionControlLedger?.hasPending(sid, ["queue"])) {
    void drainSessionControlQueue(sid)
      .catch((error) => console.error("[openscout-runtime] lifecycle session control drain failed", error));
  }
  if (followupQueueService?.hasQueued(sid)) {
    void drainSessionFollowupQueue(sid, { onlyIfIdle: false })
      .catch((error) => console.error("[openscout-runtime] lifecycle followup drain failed", error));
  }
});

function isFollowupItemAllowed(item: import("@openscout/protocol").QueuedSessionFollowup): boolean {
  if (!item.shareId) return true;
  if (!shareCustodyService) return true;
  if (item.authGeneration < shareCustodyService.currentAuthGeneration()) return false;
  const share = shareCustodyService.getShare(item.shareId);
  return Boolean(share && !share.revokedAt);
}

async function drainSessionFollowupQueue(
  sessionId: string,
  options: { onlyIfIdle?: boolean } = {},
): Promise<import("./presence-fleet/followup-queue.js").DispatchFollowupResult> {
  if (!followupQueueService) {
    return { dispatched: false, item: null, reason: "empty" };
  }
  const key = sessionId.trim();
  if (!key || !followupQueueService.hasQueued(key)) {
    return { dispatched: false, item: null, reason: "empty" };
  }
  if (drainingFollowupSessions.has(key)) {
    return { dispatched: false, item: null, reason: "session_busy", detail: "Follow-up dispatch already in progress for this session." };
  }
  if (options.onlyIfIdle) {
    const target = resolveSessionActuationTarget(key, {});
    if (target.kind === "local" && findActiveFlightForLocalEndpoint(target.endpoint, true)) {
      return { dispatched: false, item: null, reason: "session_busy", detail: "Session is busy; follow-up will send when the current turn ends." };
    }
  }
  drainingFollowupSessions.add(key);
  try {
    return await followupQueueService.dispatchNext(key, {
      isAllowed: isFollowupItemAllowed,
      deliver: async (item) => {
        const steered = await steerBrokerSession(item.sessionId, {
          prompt: item.body,
          requestId: item.requestId,
          attribution: {
            actorId: item.actorId,
            rootActorId: item.actorId,
            source: item.shareId ? "scoped" : item.actorId === operatorActorId ? "local-admin" : "unverified",
            ...(item.shareId ? { via: { shareId: item.shareId } } : {}),
          },
          allowRemoteForward: true,
          ...(item.hostNodeId && item.hostNodeId !== nodeId ? { host: item.hostNodeId } : {}),
        });
        if (steered.ok && steered.steered) {
          return { ok: true, detail: steered.detail ?? "Steered active session.", receipt: steered };
        }
        // Only fall through to next-turn delivery after a proven no-write
        // refusal. Uncertain or failed writes must never be replayed onto
        // another surface.
        const provenNoWrite = !("uncertain" in steered && steered.uncertain === true) && (
          steered.code === "no_active_turn"
          || steered.code === "steer_unsupported"
          || steered.code === "not_found"
          || steered.code === "no_live_surface"
        );
        if (!provenNoWrite) {
          return {
            ok: false,
            detail: steered.detail ?? `Steer did not confirm no-write (${steered.code}); refusing duplicate fallback.`,
            receipt: steered,
          };
        }
        const conversation = runtime.conversation(item.sessionId);
        if (conversation) {
          const messageId = createRuntimeId("msg");
          await postConversationMessage({
            id: messageId,
            conversationId: conversation.id,
            actorId: item.actorId,
            originNodeId: nodeId,
            class: "agent",
            body: item.body,
            visibility: "workspace",
            policy: "durable",
            createdAt: Date.now(),
            metadata: {
              followupQueueId: item.id,
              followupRequestId: item.requestId,
              ...(item.shareId ? { shareId: item.shareId } : {}),
            },
          });
          return { ok: true, detail: `Posted follow-up to conversation ${conversation.id}.`, receipt: { messageId, conversationId: conversation.id } };
        }
        const accepted = await deliveryAcceptanceService.accept({
          requestId: item.requestId,
          requesterId: item.actorId,
          requesterNodeId: nodeId,
          intent: "consult",
          body: item.body,
          target: {
            kind: "session_id",
            sessionId: item.sessionId,
            ...(item.hostNodeId && item.hostNodeId !== nodeId ? { host: item.hostNodeId } : {}),
          },
          targetSessionId: item.sessionId,
          ensureAwake: true,
          labels: ["followup-queue", ...(item.shareId ? [`share:${item.shareId}`] : [])],
        });
        return { ok: true, detail: `Dispatched follow-up to session ${item.sessionId}.`, receipt: accepted };
      },
    });
  } finally {
    drainingFollowupSessions.delete(key);
  }
}

const presenceBus = new EphemeralPresenceBus({
  currentAuthGeneration: () => shareCustodyService?.currentAuthGeneration() ?? 1,
});
meshAccessStore?.onGenerationChange?.((generation) => {
  presenceBus.onAuthGenerationChange(generation);
});

const readFleetProviderQuotas = async (url: URL) => {
  const snapshot = runtime.peek();
  return aggregateFleetProviderQuotas({
    localNodeId: nodeId,
    localNodeName: nodeName,
    endpoints: snapshot.endpoints,
    peers: Object.values(snapshot.nodes ?? {}),
    url,
    fetchPeerQuotas: async (peer, querySuffix, timeoutMs) => {
      const response = await daemonMeshPeerFetch(
        peer.brokerUrl!,
        `/v1/mesh/provider-quotas${querySuffix}`,
        {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
          responseTimeoutMs: timeoutMs,
        },
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return (await response.json()) as MeshProviderQuotasPayload;
    },
  });
};

const observerSupervisor = new ObserverSupervisor({
  readConfig: createObserverConfigReader(),
  warn: (message, error) => console.warn(`[openscout-runtime] ${message}`, error ?? ""),
});
if (vercelBoardService) {
  observerSupervisor
    .register(createBoardObserverAdapter("hosted-board", vercelBoardService))
    .register(createBoardObserverAdapter("vercel-board", vercelBoardService));
}

const terminalReportDeliveryService = new BrokerTerminalReportDeliveryService({
  nodeId,
  flightById: (id) => journal.getFlight(id),
  postMessage: postConversationMessage,
  markDelivered: (flightId, expected) => durableStore.runWrite(async () => {
    const current = journal.getFlight(flightId);
    if (!current || !matchesPendingTerminalReport(current, expected)) return false;
    const flight: FlightRecord = { ...current, metadata: { ...current.metadata,
      terminalReport: { ...expected, status: "delivered", deliveredAt: Date.now() },
    } };
    await durableStore.commitEntries({ kind: "flight.record", flight, preserveCurrent: true }, async () => {
      await runtime.upsertFlight(flight, { preserveCurrent: true });
    });
    return true;
  }),
  warn: (message, error) => console.warn(message, error),
});
let terminalReportRecoveryFlights: Iterator<FlightRecord> | undefined;
function recoverTerminalReports(): void {
  terminalReportRecoveryFlights ??= journal.pendingTerminalReports();
  let scanned = 0;
  while (scanned < 256 && terminalReportDeliveryService.availableCapacity > 0) {
    const next = terminalReportRecoveryFlights.next();
    if (next.done) { terminalReportRecoveryFlights = undefined; break; }
    scanned++;
    void terminalReportDeliveryService.deliver(next.value.id);
  }
}

const invocationResultDeliveryService = new BrokerInvocationResultDeliveryService({
  flightForInvocation: (id) => runtime.flightForInvocation(id),
  postMessage: postConversationMessage,
  markDelivered: (invocationId, expected) => durableStore.runWrite(async () => {
    const current = runtime.flightForInvocation(invocationId);
    if (!current || !matchesPendingInvocationResultReply(current, expected)) return false;
    const { message: _deliveredMessage, ...compactExpected } = expected;
    const flight: FlightRecord = { ...current, metadata: {
      ...current.metadata,
      resultReply: { ...compactExpected, messageId: expected.message.id, status: "delivered", deliveredAt: Date.now() },
    } };
    await durableStore.commitEntries({ kind: "flight.record", flight }, async () => { await runtime.upsertFlight(flight); });
    return true;
  }),
  markSuperseded: (invocationId, expected, refusal) => durableStore.runWrite(async () => {
    const current = runtime.flightForInvocation(invocationId);
    if (!current || !matchesPendingInvocationResultReply(current, expected)) return false;
    const { message: _supersededMessage, ...compactExpected } = expected;
    const flight: FlightRecord = { ...current, metadata: { ...current.metadata,
      resultReply: { ...compactExpected, messageId: expected.message.id, status: "superseded", supersededAt: Date.now(), refusal } } };
    await durableStore.commitEntries({ kind: "flight.record", flight }, async () => { await runtime.upsertFlight(flight); });
    return true;
  }),
  warn: (message, error) => console.warn(message, error),
});
let resultRecoveryFlights: Iterator<FlightRecord> | undefined;
function recoverInvocationResultReplies(): void {
  resultRecoveryFlights ??= journal.pendingInvocationResultFlights();
  let scanned = 0;
  while (scanned < 256 && invocationResultDeliveryService.availableCapacity > 0) {
    const next = resultRecoveryFlights.next();
    if (next.done) { resultRecoveryFlights = undefined; break; }
    scanned += 1;
    void invocationResultDeliveryService.deliver(next.value.invocationId);
  }
}

const sandboxHarnessHomeRoot = join(supportDirectory, "sandboxes");
const sandboxBridgeRoot = join(supportDirectory, "sandbox-bridges");
const sandboxLeaseStore = new SandboxLeaseStore(defaultSandboxLeaseDbPath(supportDirectory));
const daemonSidecarSettings = loadDaemonSandboxSidecarSettings();
const daemonOciEgressSidecar = daemonSidecarSettings
  ? createDaemonOciEgressSidecar({
      image: daemonSidecarSettings.image,
      listenPort: daemonSidecarSettings.listenPort,
      bridgeRootDir: sandboxBridgeRoot,
      localWagIssuerUrl: brokerControlUrl,
    })
  : undefined;
const sandboxManager = new SandboxManager({
  ownerNodeId: nodeId,
  store: sandboxLeaseStore,
  profiles: loadSandboxProfiles(),
  providers: [
    new HostSandboxProvider(),
    new OciSandboxProvider({
      allowedHarnessHomeRoot: sandboxHarnessHomeRoot,
      ...(daemonOciEgressSidecar ? { egressSidecar: daemonOciEgressSidecar } : {}),
    }),
    new AppleContainerSandboxProvider({ allowedHarnessHomeRoot: sandboxHarnessHomeRoot }),
  ],
});

let v2Runtime: ReturnType<typeof createScoutRuntime> | null = null;
let v2MeshBridge: ReturnType<typeof createV2MeshBridge> | null = null;
let v2HttpMount: ReturnType<typeof createV2HttpMount> | null = null;
try {
  const v2MeshIdentity = loadOrCreateV2MeshIdentity(nodeId, join(controlHome, "v2-mesh-identity.json"));
  v2Runtime = createScoutRuntime({
    localNodeId: nodeId,
    storePath: join(controlHome, "v2-routing.sqlite"),
    forwarder: new MeshForwarder({ identity: v2MeshIdentity }),
    onlyInstalledAcp: false,
  });
  const v2MeshListenPort = process.env.OPENSCOUT_V2_MESH_PORT
    ? Number.parseInt(process.env.OPENSCOUT_V2_MESH_PORT, 10)
    : undefined;
  v2MeshBridge = createV2MeshBridge({
    nodeId,
    identityFilePath: join(controlHome, "v2-mesh-identity.json"),
    runtime: v2Runtime,
    ...(typeof v2MeshListenPort === "number" && Number.isFinite(v2MeshListenPort) ? { listenPort: v2MeshListenPort } : {}),
  });
  v2HttpMount = createV2HttpMount({
    pipeline: v2Runtime.pipeline,
    authorizeRequest: (req, pathname) => {
      let access: ReturnType<typeof brokerPrincipalAccess>;
      try {
        access = brokerPrincipalAccess(req as never, pathname, operatorHub, verifyTurnCredentialHere);
      } catch (error) {
        return {
          ok: false,
          status: error instanceof PrincipalAccessError ? error.status : 503,
          error: error instanceof PrincipalAccessError ? error.code : "principal_policy_unavailable",
        };
      }
      if (
        access.claims
        && (access.claims.agentId === operatorActorId
          || access.claims.agentId === "operator"
          || actorDirectory(runtime.peek().actors ?? {})[access.claims.agentId]?.kind === "person")
      ) {
        return { ok: false, status: 403, error: "turn_agent_required" };
      }
      const tc = req.transportContext as { scoped?: boolean; guest?: unknown; peer?: unknown; transport?: string } | undefined;
      if (tc?.scoped) return { ok: false, status: 403, error: "access_denied" };
      if (tc && (tc.guest || tc.peer || (tc.transport && !["unix-socket", "loopback"].includes(tc.transport)))) {
        return { ok: false, status: 403, error: "local_only" };
      }
      return { ok: true };
    },
    authorizeGateAnswer: (req, requestedSenderId) => {
      if (!brokerAttributionRequiresOperator((req as { transportContext?: never }).transportContext)) {
        return { ok: false, status: 403, error: "operator_attribution_required" };
      }
      return { ok: true, senderId: requestedSenderId || operatorActorId };
    },
  });
} catch (v2BootError) {
  console.warn(
    `[broker] v2 runtime initialized in degraded fallback mode: ${v2BootError instanceof Error ? v2BootError.message : String(v2BootError)}`,
  );
  v2Runtime = null;
  v2MeshBridge = null;
  v2HttpMount = null;
}

const localInvocationService = new BrokerLocalInvocationService({
  cloudSteerApprovals,
  launchAdmission: macHostLaunchAdmission,
  pendingTaskFollowups: id => journal.pendingTaskFollowups(id),
  nodeId,
  isLocalAgentEndpointAlive,
  runtime,
  endpointResolver: localEndpointResolver,
  // An archived agent thread starts no worker: a delayed, retried or
  // recovered dispatch must not revive the fork that archiving stopped.
  refuseLaunch: (invocation) => {
    const conversationId = invocation.conversationId;
    const conversation = conversationId ? runtime.peek().conversations[conversationId] : undefined;
    return conversation?.kind === "thread" && readAgentThreadPin(conversation.metadata) && threadArchivedAt(conversation) !== undefined
      ? `thread_archived: thread ${conversationId} is archived; send a new message in it to reopen it`
      : undefined;
  },
  activeInvocationTasks,
  activeTurnTracker,
  transitionInvocation,
  persistEndpoint,
  persistEndpointWithoutRecovery: upsertEndpointDurably,
  // Lazily bound: dispatchRecoveryService is constructed later in this module,
  // and deferral only fires during dispatch, long after initialization.
  deferInvocationRetry: (invocationId, notBeforeTs) =>
    dispatchRecoveryService.deferInvocation(invocationId, notBeforeTs),
  postInvocationStatusMessage,
  deliverInvocationResult: (invocationId) => invocationResultDeliveryService.deliver(invocationId),
  existingBrokerReplyForInvocation,
  completeInvocationForBrokerReply,
  messageVisibilityForConversation,
  scoutbotReplyProvenanceMetadata,
  invokePairingSessionEndpoint,
  invokeA2AHttpEndpoint,
  invokeLocalAgentEndpoint: (endpoint, invocation, hooks) =>
    v2Runtime && process.env.OPENSCOUT_V2_LOCAL_INVOCATION === "1" && isV2StructuredTransport(endpoint.transport)
      ? invokeLocalEndpointViaV2(endpoint, invocation, hooks, {
          runtime: v2Runtime,
          fallbackInvoke: invokeLocalAgentEndpoint,
        })
      : invokeLocalAgentEndpoint(endpoint, invocation, hooks),
  sandboxManager,
  hostWorkloadPolicy,
  attachSandboxReceiptToFlight,
  invokeSandboxedInvocation: async ({ invocation, flightId, decision, actor, agent, previousEndpoint, signal, timeoutMs }) => {
    // Resolve the authorized target workspace strictly from destination-broker records:
    // durable target actor/agent/endpoint root or broker-stamped fresh project root.
    // Never trust raw caller invocation.context or fall back to daemon process.cwd().
    const brokerAuthorizedRoot =
      typeof invocation.metadata?.brokerAuthorizedProjectRoot === "string"
      && invocation.metadata.brokerAuthorizedProjectRoot.trim()
        ? invocation.metadata.brokerAuthorizedProjectRoot.trim()
        : undefined;
    const targetEndpointRoot =
      typeof previousEndpoint?.projectRoot === "string" && previousEndpoint.projectRoot.trim()
        ? previousEndpoint.projectRoot.trim()
        : typeof previousEndpoint?.cwd === "string" && previousEndpoint.cwd.trim()
          ? previousEndpoint.cwd.trim()
          : undefined;
    const targetAgentRoot =
      typeof agent?.metadata?.projectRoot === "string" && agent.metadata.projectRoot.trim()
        ? agent.metadata.projectRoot.trim()
        : typeof agent?.metadata?.cwd === "string" && agent.metadata.cwd.trim()
          ? agent.metadata.cwd.trim()
          : typeof actor?.metadata?.projectRoot === "string" && actor.metadata.projectRoot.trim()
            ? actor.metadata.projectRoot.trim()
            : typeof actor?.metadata?.cwd === "string" && actor.metadata.cwd.trim()
              ? actor.metadata.cwd.trim()
              : undefined;
    // Named agent/endpoint roots take precedence over brokerAuthorizedProjectRoot;
    // fresh sandbox project targets carry brokerAuthorizedProjectRoot with no named endpoint.
    const recordedTargetRoot = targetAgentRoot ?? targetEndpointRoot;
    const authorizedRawRoot = recordedTargetRoot ?? brokerAuthorizedRoot;
    if (!authorizedRawRoot) {
      throw new Error(
        `Cannot determine an authorized target workspace for sandboxed invocation ${invocation.id} (target=${invocation.targetAgentId}).`,
      );
    }
    const projectRoot = realpathSync(authorizedRawRoot);
    if (recordedTargetRoot && brokerAuthorizedRoot && realpathSync(brokerAuthorizedRoot) !== projectRoot) {
      throw new Error(
        `Broker project root conflicts with target agent workspace (${brokerAuthorizedRoot} !== ${projectRoot}).`,
      );
    }
    if (!statSync(projectRoot).isDirectory() || !existsSync(join(projectRoot, ".git"))) {
      throw new Error(`Authorized sandbox workspace is not a Git repository directory: ${projectRoot}`);
    }
    const callerRootRaw =
      typeof invocation.context?.projectRoot === "string" && invocation.context.projectRoot.trim()
        ? invocation.context.projectRoot.trim()
        : undefined;
    if (callerRootRaw) {
      const callerCanonical = realpathSync(callerRootRaw);
      if (callerCanonical !== projectRoot) {
        throw new Error(
          `Caller-supplied projectRoot conflicts with authorized target workspace (${callerCanonical} !== ${projectRoot}).`,
        );
      }
    }

    const resolvedTargetHarness =
      invocation.execution?.harness
      ?? previousEndpoint?.harness
      ?? (typeof agent?.metadata?.harness === "string" ? agent.metadata.harness : undefined);
    if (resolvedTargetHarness !== "claude" && resolvedTargetHarness !== "codex") {
      throw new Error(
        `Harness '${resolvedTargetHarness ?? "(unspecified)"}' is not supported inside Linux sandboxes in v1 (specify 'claude' or 'codex').`,
      );
    }
    const model = invocation.execution?.model?.trim();
    if (model && model.startsWith("-")) {
      throw new Error(`Invalid sandbox model flag value: ${model}`);
    }
    // Note: in-sandbox talkback forwarding requires a container-reachable egress sidecar
    // transport (wired in the follow-up sidecar PR) and is intentionally omitted here
    // rather than advertising unreachable host loopback.
    const result = await executeSandboxedTurn({
      ownerNodeId: nodeId,
      provider: decision.provider,
      profile: decision.profile,
      config: decision.config,
      projectRoot,
      agentId: invocation.targetAgentId,
      ...(decision.executionMode ? { executionMode: decision.executionMode } : {}),
      ...(decision.workload ? { workload: decision.workload } : {}),
      invocationId: invocation.id,
      flightId,
      conversationId: invocation.conversationId,
      prompt: invocation.task,
      harness: resolvedTargetHarness,
      model,
      harnessHomeRootDir: sandboxHarnessHomeRoot,
      store: sandboxLeaseStore,
      signal,
      timeoutMs,
      buildCommand: ({ prompt, harness: activeHarness, model: activeModel }) => {
        if (activeHarness === "codex") {
          return {
            command: [
              "codex",
              "exec",
              ...(activeModel ? ["--model", activeModel] : []),
              "--",
              prompt,
            ],
          };
        }
        return {
          command: [
            "claude",
            "-p",
            ...(activeModel ? ["--model", activeModel] : []),
            "--",
            prompt,
          ],
        };
      },
    });
    return {
      ok: result.ok,
      output: result.stdout.trim() || result.stderr.trim(),
      receipt: result.receipt,
      error: result.error,
    };
  },
  error: (message, detail) => console.error(message, detail),
  warn: (message) => console.warn(message),
});

const localAgentSyncService = new BrokerLocalAgentSyncService({
  nodeId,
  configuredCoreAgentIds,
  runtime,
  registrySignature: readRelayAgentRegistrySignature,
  migrateRelayAgentKeys: migrateUnqualifiedRelayAgentKeys,
  readRelayAgentOverrides,
  loadRegisteredLocalAgentBindings,
  clearGitBranchCache,
  isGeneratedLocalAgentMetadata,
  isLocalAgentEndpointAlive,
  isLocalAgentEndpointAliveAsync,
  isLocalAgentSessionAlive,
  isLocalAgentSessionAliveAsync,
  isAcpEndpointAlive: (endpoint) => hasLiveAcpWorker(endpoint.id),
  shouldDisableGeneratedCodexEndpoint,
  upsertActor: upsertActorDurably,
  upsertAgent: upsertAgentDurably,
  persistEndpoint,
  retireLegacyPairingSessionAgents: () => managedSessionService.retireLegacyPairingSessionAgents(),
  reconcileManagedPairingEndpoints: () => managedSessionService.reconcileManagedPairingEndpoints(),
  reconcileStaleWorkingFlights,
  reconcileStaleLocalDeliveries,
  log: (message) => console.log(message),
});

// Prime required bootstrap identities in memory before routes are built. Their
// journal/SQLite write runs after the listeners bind, so replaying a large
// pilot journal cannot make launchd report a dead broker for several minutes.
await runtime.upsertNode(localNode);
await runtime.upsertActor(systemActor);

function operatorActorDisplayName(): string {
  return resolveOperatorName().trim() || operatorActorId;
}

function brokerActorDisplayName(snapshot: ReturnType<typeof runtime.snapshot>, actorId: string): string {
  return resolveBrokerActorDisplayName(snapshot, actorId, {
    operatorActorId,
    operatorDisplayName: operatorActorDisplayName,
  });
}

async function createCardlessProjectSessionForDelivery(input: {
  projectPath: string;
  execution?: InvocationRequest["execution"];
  projectAgent?: { handle?: string };
  workspace?: "new_worktree";
  crewRole?: string;
  /** Start the session with no way to write or to call Scout. */
  readOnly?: boolean;
  requesterId: string;
  createdAt: number;
}) {
  void input.requesterId;
  void input.createdAt;
  const projectRoot = resolve(expandHomePath(input.projectPath));
  const requestedHarness = input.execution?.harness;
  const { harness, transport } = resolveCardlessSessionSpawnTarget(requestedHarness, {
    claudeTransport: input.readOnly
      ? "claude_stream_json"
      : (process.env.OPENSCOUT_CLAUDE_CARDLESS_TRANSPORT ?? process.env.OPENSCOUT_CLAUDE_TRANSPORT),
    antigravityTransport: process.env.OPENSCOUT_ANTIGRAVITY_TRANSPORT,
    cwd: projectRoot,
  });
  const readOnly = input.readOnly ? readOnlySessionLaunch(harness, transport) : null;
  const reasoningEffort = input.execution?.reasoningEffort?.trim();
  // Grok carries effort over ACP on `session/set_model`; Kimi exposes no
  // equivalent, so it stays a hard rejection there.
  if (reasoningEffort && harness === "kimi") {
    throw new Error(
      "kimi runtime profile does not support reasoning effort through its ACP transport",
    );
  }
  const launchArgs = [...launchArgsForCardlessSession(harness, input.execution), ...(readOnly?.launchArgs ?? [])];
  const sessionId = createRuntimeId("session");
  const projectName = basename(projectRoot) || projectRoot;
  const snapshot = runtime.peek();
  const projectSessionIndex = Object.values(snapshot.endpoints).filter((endpoint) => {
    const endpointProjectRoot = endpoint.projectRoot
      ?? (typeof endpoint.metadata?.projectRoot === "string" ? endpoint.metadata.projectRoot : undefined)
      ?? endpoint.cwd;
    return endpoint.metadata?.cardless === true
      && endpoint.harness === harness
      && Boolean(endpointProjectRoot)
      && resolve(expandHomePath(endpointProjectRoot!)) === projectRoot;
  }).length;
  const occupied = collectOccupiedDefinitionIdsFromBrokerSnapshot(snapshot);
  const requestedHandle = input.projectAgent?.handle?.trim();
  const provisionalName = resolveProjectProvisionalAgentName({
    explicitName: requestedHandle,
    occupied,
    seedParts: [
      "cardless-project-session",
      input.requesterId,
      projectRoot,
      harness,
      projectSessionIndex,
    ],
  });
  // Runs before any record exists for this request, so a refusal is pre-effect.
  let sessionWorkspace: Awaited<ReturnType<typeof resolveSessionWorkspace>>;
  try {
    sessionWorkspace = await resolveSessionWorkspace({
      projectRoot,
      agentName: provisionalName,
      workspace: input.workspace,
      ownerSessionId: sessionId,
    });
  } catch (error) {
    throw new RetryablePreEffectFailure(error instanceof Error ? error.message : String(error));
  }
  const registered = await registerCardlessSession({
    upsertActor: upsertActorDurably,
    upsertEndpoint: persistEndpoint,
  }, {
    sessionId,
    handle: provisionalName,
    transport,
    harness,
    cwd: sessionWorkspace.cwd,
    workspaceOwnership: sessionWorkspace.ownership,
    projectRoot,
    nodeId,
    ...(input.execution?.model?.trim() ? { model: input.execution.model.trim() } : {}),
    ...(input.execution?.reasoningEffort?.trim() ? { reasoningEffort: input.execution.reasoningEffort.trim() } : {}),
    ...(input.execution?.placement ? { placement: input.execution.placement } : {}),
    ...(launchArgs.length > 0 ? { launchArgs } : {}),
    ...(input.crewRole?.trim() ? { crewRole: input.crewRole.trim() } : {}),
    ...(readOnly ? { permissions: readOnly.permissions } : {}),
  });
  const endpoint = runtime.peek().endpoints[registered.endpointId];
  if (!endpoint) {
    throw new Error(`cardless session endpoint ${registered.endpointId} was not registered`);
  }
  return {
    kind: "resolved_session" as const,
    session: {
      sessionId: registered.sessionId,
      actorId: registered.actorId,
      endpoint,
      label: cardlessSessionDisplayName({ handle: provisionalName, projectName }),
      nodeId: endpoint.nodeId,
    },
  };
}

/** Trusted, reachable peers in this mesh — the only nodes a session may be woken or started on. */
function trustedReachableMeshPeers() {
  const trustedNodeIds = new Set(
    trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? [],
  );
  return Object.values(runtime.peek().nodes).filter((node) =>
    node.id !== nodeId
    && node.meshId === meshId
    && trustedNodeIds.has(node.id)
    && isReachableMeshNode(node)
  );
}

function isLocalDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function localCandidateProjectRoots(snapshot: ReturnType<typeof runtime.snapshot>): string[] {
  const roots: string[] = [];
  for (const agent of Object.values(agentDirectory(snapshot.agents))) {
    if (agent.homeNodeId !== nodeId) continue;
    const root = agent.metadata?.projectRoot;
    if (typeof root === "string" && root.trim()) roots.push(root.trim());
  }
  for (const endpoint of Object.values(snapshot.endpoints)) {
    if (endpoint.nodeId !== nodeId) continue;
    if (typeof endpoint.projectRoot === "string" && endpoint.projectRoot.trim()) {
      roots.push(endpoint.projectRoot.trim());
    }
    const metaRoot = endpoint.metadata?.projectRoot;
    if (typeof metaRoot === "string" && metaRoot.trim()) {
      roots.push(metaRoot.trim());
    }
  }
  return roots;
}

/**
 * Project-path asks start a new session where the project lives. A path that
 * exists here starts locally; otherwise trusted peers are asked (most likely
 * owner first) and the winning peer-owned endpoint is adopted, so dispatch
 * forwards the invocation to that machine.
 */
async function createProjectSessionForDelivery(
  input: Parameters<typeof createCardlessProjectSessionForDelivery>[0] & { host?: string; environment?: string; profile?: string },
) {
  const { host, environment, profile, ...localInput } = input;
  if (environment && !isCloudHost(host)) {
    throw new RetryablePreEffectFailure("A provider environment applies only to a cloud session.");
  }
  if (isCloudHost(host)) {
    const requestedHarness = input.execution?.harness;
    const claudeAvailable = cloudProviderAcceptsHarness("managed-agents", requestedHarness)
      && await isCloudProviderAvailable("managed-agents");
    const codexAvailable = cloudProviderAcceptsHarness("codex-cloud", requestedHarness)
      && await isCloudProviderAvailable("codex-cloud");
    const resolvedCloud = resolveCloudProviderForHarness(requestedHarness, {
      claude: claudeAvailable,
      codex: codexAvailable,
    });
    if (!resolvedCloud.ok) {
      throw new RetryablePreEffectFailure(resolvedCloud.error);
    }
    if (environment && resolvedCloud.provider !== "codex-cloud") {
      throw new RetryablePreEffectFailure(`${CLOUD_AGENT_PROVIDERS[resolvedCloud.provider].label} has one environment, so a session cannot name another.`);
    }
    const sessionId = createRuntimeId("cloud");
    const actorId = sessionId;
    const endpointId = `endpoint.${actorId}.${nodeId}.${resolvedCloud.transport}`;
    const displayName = CLOUD_AGENT_PROVIDERS[resolvedCloud.provider].label;
    const requestedProject = input.projectPath?.trim();
    const contextRepo = requestedProject && requestedProject.toLowerCase() !== "cloud" ? requestedProject : undefined;
    const actor: Parameters<typeof upsertActorDurably>[0] = {
      id: actorId,
      kind: "agent",
      displayName,
      handle: actorId,
      labels: ["cloud", resolvedCloud.provider],
      metadata: {
        cardless: true,
        cloud: true,
        cloudProvider: resolvedCloud.provider,
        origin: "scout",
        nodeId,
        ...(contextRepo ? { repo: contextRepo } : {}),
        ...(input.execution?.model?.trim() ? { model: input.execution.model.trim() } : {}),
      },
    };
    const endpoint: AgentEndpoint = {
      id: endpointId,
      agentId: actorId,
      nodeId,
      harness: resolvedCloud.harness as AgentEndpoint["harness"],
      transport: resolvedCloud.transport as AgentEndpoint["transport"],
      state: "idle",
      sessionId,
      metadata: {
        cardless: true,
        cloud: true,
        cloudProvider: resolvedCloud.provider,
        origin: "scout",
        ...(contextRepo ? { repo: contextRepo } : {}),
        ...(input.execution?.model?.trim() ? { model: input.execution.model.trim() } : {}),
        ...(input.execution?.reasoningEffort?.trim() ? { reasoningEffort: input.execution.reasoningEffort.trim() } : {}),
        // The invocation starts the provider's session from this endpoint.
        ...(environment ? { envId: environment } : {}),
      },
    };
    await upsertActorDurably(actor);
    await persistEndpoint(endpoint);
    return {
      kind: "resolved_session" as const,
      session: {
        sessionId,
        actorId,
        endpoint,
        label: displayName,
        nodeId,
      },
    };
  }
  let onlyPeer: NodeDefinition | undefined;
  if (host?.trim()) {
    const snapshot = runtime.peek();
    const resolution = resolveMeshHost({
      host,
      localNode: snapshot.nodes[nodeId],
      nodes: Object.values(snapshot.nodes).filter((node) => node.meshId === meshId),
      trustedNodeIds: new Set(trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? []),
      isReachable: isReachableMeshNode,
    });
    // Host resolution precedes every effect of this request: no actor, conversation,
    // message, session or peer call exists yet. Only the idempotent local-agent
    // registry refresh has run, which is not caused by this request. So these
    // refusals are pre-effect, and the same request ID may be retried once fixed.
    if (resolution.kind === "local") {
      const localRoot = resolveRemoteProjectRoot({
        projectPath: input.projectPath,
        projectHint: buildMeshProjectHint(input.projectPath),
        candidateRoots: localCandidateProjectRoots(snapshot),
        nodeId,
      });
      if (!localRoot.ok) {
        throw new RetryablePreEffectFailure(
          localRoot.reason === "project_ambiguous"
            ? `--on ${host} is this machine: ${localRoot.detail}.`
            : `--on ${host} is this machine, and ${input.projectPath} is not a folder here.`,
        );
      }
      return createCardlessProjectSessionForDelivery({ ...localInput, projectPath: localRoot.projectRoot });
    }
    if (resolution.kind === "ambiguous") {
      throw new RetryablePreEffectFailure(
        `--on ${host} matches more than one machine: `
        + resolution.nodes.map((node) => `${scoutSessionHostForNode(node)} (${node.id}${node.id === nodeId ? ", this machine" : ""})`).join(", ")
        + ". Use the node id with --on.",
      );
    }
    if (resolution.kind === "unknown") {
      throw new RetryablePreEffectFailure(
        `--on ${host}: no mesh machine by that name.`
        + (resolution.knownHosts.length ? ` Known machines: ${resolution.knownHosts.join(", ")}.` : " This broker knows no mesh peers yet.")
        + " --on starts work only on machines in this mesh; signing in to the same account does not add a machine."
        + ` If ${host} runs Scout, join it with \`scout mesh enroll ${host}\`, then see it in \`scout machines\`.`,
      );
    }
    if (resolution.kind === "not_trusted") {
      throw new RetryablePreEffectFailure(
        `--on ${host}: ${scoutSessionHostForNode(resolution.node)} is in the mesh but not a trusted peer, so Scout will not start work there. `
        + "The operator can enroll it with `scout mesh enroll`.",
      );
    }
    if (resolution.kind === "unreachable") {
      throw new RetryablePreEffectFailure(
        `--on ${host}: ${scoutSessionHostForNode(resolution.node)} is trusted but not reachable right now`
        + (resolution.node.lastSeenAt ? ` (last seen ${new Date(resolution.node.lastSeenAt).toISOString()})` : "")
        + ". Check it with `scout mesh peers`.",
      );
    }
    onlyPeer = resolution.node;
  } else {
    const projectRoot = resolve(expandHomePath(input.projectPath));
    if (isLocalDirectory(projectRoot)) {
      return createCardlessProjectSessionForDelivery(localInput);
    }
  }
  const execution = input.execution;
  const projectHint = buildMeshProjectHint(input.projectPath);
  const request: MeshProjectSessionStartInput = {
    projectPath: input.projectPath.trim(),
    ...(projectHint ? { projectHint } : {}),
    ...(execution?.harness ? { harness: execution.harness } : {}),
    ...(profile?.trim() ? { profile: profile.trim() } : {}),
    ...(execution?.model?.trim() ? { model: execution.model.trim() } : {}),
    ...(execution?.reasoningEffort?.trim() ? { reasoningEffort: execution.reasoningEffort.trim() } : {}),
    ...(execution?.placement ? { placement: execution.placement } : {}),
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(execution?.sandbox ? { sandbox: execution.sandbox } : {}),
    ...(execution?.executionMode ? { executionMode: execution.executionMode } : {}),
    ...(execution?.workload?.trim() ? { workload: execution.workload.trim() } : {}),
    requesterId: input.requesterId,
  };
  const agents = Object.values(agentDirectory(runtime.peek().agents));
  const started = await startSessionOnPeers({
    localNodeId: nodeId,
    peers: onlyPeer ? [onlyPeer] : trustedReachableMeshPeers(),
    peerProjectRoots: (peerNodeId) => agents.flatMap((agent) => {
      const root = agent.homeNodeId === peerNodeId ? agent.metadata?.projectRoot : undefined;
      return typeof root === "string" && root.trim() ? [root.trim()] : [];
    }),
    postJson: (brokerBaseUrl, path, payload) => postMeshPeerJson(
      brokerBaseUrl,
      path,
      payload,
      daemonMeshPeerFetch,
      { timeoutMs: request.workspace === "new_worktree" ? 30_000 : 15_000 },
    ),
    registry: { upsertActor: upsertActorDurably, upsertEndpoint: persistEndpoint },
    log: (message) => console.log(message),
  }, request);
  if (!started.ok) {
    if (onlyPeer) {
      const failure = started.failures[0];
      throw new Error(
        `--on ${host}: ${scoutSessionHostForNode(onlyPeer)} could not start a session in ${input.projectPath}`
        + (failure?.detail ? `: ${failure.detail}` : failure?.reason ? ` (${failure.reason})` : "")
        + ".",
      );
    }
    const peerRootsNow = (peerNodeId: string) => Object.values(agentDirectory(runtime.peek().agents)).flatMap((agent) => {
      const root = agent.homeNodeId === peerNodeId ? agent.metadata?.projectRoot : undefined;
      return typeof root === "string" && root.trim() ? [root.trim()] : [];
    });
    const suggestion = suggestHostForProjectPath(
      input.projectPath,
      Object.values(runtime.peek().nodes).filter((node) => node.id !== nodeId),
      peerRootsNow,
    );
    const peerNotes = started.failures
      .filter((failure) => failure.reason !== "project_unknown")
      .map((failure) => `${failure.host}: ${failure.detail || failure.reason}`);
    throw new Error(
      `project path ${input.projectPath} does not exist on this node`
      + (started.peersTried > 0
        ? `, and none of ${started.peersTried} trusted mesh peer(s) could start a session there`
        : ", and no trusted mesh peer is reachable")
      + (peerNotes.length ? ` (${peerNotes.join("; ")})` : "")
      + (suggestion
        ? `. ${suggestion.root} is on ${suggestion.host}: add \`--on ${suggestion.host} --project ${suggestion.root}\`.`
        : ". To name the machine, add `--on <host>` (machines and their projects: `scout hosts`)."),
    );
  }
  const endpoint = runtime.peek().endpoints[started.endpoint.id] ?? started.endpoint;
  const projectName = basename(input.projectPath.trim()) || input.projectPath;
  return {
    kind: "resolved_session" as const,
    session: {
      sessionId: endpoint.sessionId ?? started.endpoint.id,
      actorId: endpoint.agentId,
      endpoint,
      label: cardlessSessionDisplayName({
        handle: started.actor?.displayName?.trim() || endpoint.agentId,
        projectName,
      }),
      nodeId: endpoint.nodeId,
    },
  };
}

/**
 * Keep the verified sending machine on a session it started or woke. The peer
 * gets the endpoint without it: the record is this machine's own.
 */
async function recordMeshSessionPeer<T extends { ok: boolean; endpoint?: AgentEndpoint }>(
  result: T,
  peerKeyId: string | undefined,
): Promise<T> {
  if (result.ok && result.endpoint && peerKeyId) {
    await upsertEndpointDurably(withMeshPeerKeyIds(runtime.peek().endpoints[result.endpoint.id] ?? result.endpoint, [peerKeyId]));
  }
  return result;
}

/** Peer side of mesh session start: start locally only, never fan out. */
async function startMeshProjectSessionForPeer(input: MeshProjectSessionStartInput & { peerKeyId?: string }) {
  const snapshot = runtime.peek();
  const resolvedRoot = resolveRemoteProjectRoot({
    projectPath: input.projectPath,
    projectHint: input.projectHint,
    candidateRoots: localCandidateProjectRoots(snapshot),
    nodeId,
  });
  if (!resolvedRoot.ok) {
    return {
      ok: false as const,
      reason: resolvedRoot.reason,
      detail: resolvedRoot.detail,
    };
  }
  const projectRoot = resolvedRoot.projectRoot;
  // Peer-supplied harness rides in as a plain string; only a known kind narrows.
  const explicitHarness = input.harness && (AGENT_HARNESSES as readonly string[]).includes(input.harness)
    ? input.harness as AgentHarness
    : undefined;
  let profileExecution: InvocationRequest["execution"] | undefined;
  if (input.profile?.trim()) {
    const resolvedProfile = executionForBrokerRuntimeProfile({
      profileId: input.profile.trim(),
      reasoningEffort: input.reasoningEffort?.trim() || undefined,
    });
    if (!resolvedProfile) {
      return {
        ok: false as const,
        reason: "invalid_profile",
        detail: `unknown or incompatible runtime profile "${input.profile}" on ${nodeId}`,
      };
    }
    if (explicitHarness && resolvedProfile.harness && explicitHarness !== resolvedProfile.harness) {
      return {
        ok: false as const,
        reason: "runtime_conflict",
        detail: `runtime profile "${input.profile}" requires harness "${resolvedProfile.harness}"; explicit harness "${explicitHarness}" conflicts`,
      };
    }
    profileExecution = resolvedProfile;
  }
  const placement = input.placement === "foreground" || input.placement === "background" || input.placement === "sandboxed"
    ? input.placement
    : undefined;
  const harness = explicitHarness ?? profileExecution?.harness;
  const model = input.model?.trim() || profileExecution?.model;
  const reasoningEffort = input.reasoningEffort?.trim() || profileExecution?.reasoningEffort;
  try {
    const resolved = await createCardlessProjectSessionForDelivery({
      projectPath: projectRoot,
      execution: {
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(placement ? { placement } : {}),
        ...(input.sandbox ? { sandbox: input.sandbox } : {}),
        ...(input.executionMode ? { executionMode: input.executionMode } : {}),
        ...(input.workload?.trim() ? { workload: input.workload.trim() } : {}),
      } as InvocationRequest["execution"],
      ...(input.workspace === "new_worktree" ? { workspace: "new_worktree" as const } : {}),
      requesterId: input.requesterId?.trim() || "mesh-peer",
      createdAt: Date.now(),
    });
    const actor = runtime.peek().actors[resolved.session.actorId];
    return await recordMeshSessionPeer({
      ok: true as const,
      endpoint: resolved.session.endpoint,
      ...(actor ? { actor } : {}),
    }, input.peerKeyId);
  } catch (error) {
    return {
      ok: false as const,
      reason: "start_failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function launchArgsForCardlessSession(
  harness: AgentHarness,
  execution: InvocationRequest["execution"] | undefined,
): string[] {
  const model = execution?.model?.trim();
  const reasoningEffort = execution?.reasoningEffort?.trim();
  if (harness === "codex") {
    return normalizeCodexAppServerLaunchArgs([
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["--reasoning-effort", reasoningEffort] : []),
    ]);
  }
  if (harness === "claude") {
    return [
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["--effort", reasoningEffort] : []),
    ];
  }
  if (harness === "grok") {
    return [
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["--reasoning-effort", reasoningEffort] : []),
    ];
  }
  if (harness === "pi") {
    return [
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["--thinking", reasoningEffort === "none" ? "off" : reasoningEffort] : []),
    ];
  }
  return [];
}

async function createIsolatedAgentEndpointForInvocation(
  invocation: InvocationRequest,
): Promise<AgentEndpoint | null> {
  const agent = runtime.agent(invocation.targetAgentId);
  // Session-kind targets have no AgentDefinition. They already own an
  // isolated endpoint, so the resolver may continue with that endpoint.
  if (!agent) return null;

  const requestedHarness = invocation.execution?.harness;
  const candidateEndpoints = runtime.endpointsForAgent(agent.id, {
    nodeId,
    ...(requestedHarness ? { harness: requestedHarness } : {}),
  });
  const baseEndpoint = (agent.id === "scoutbot"
    ? candidateEndpoints.find((endpoint) => endpoint.metadata?.source === "scoutbot")
    : candidateEndpoints[0])
    ?? runtime.endpointsForAgent(agent.id, { nodeId })[0]
    ?? null;
  const projectRoot = brokerTargetProjectRoot(agent, baseEndpoint);
  if (!projectRoot) {
    throw new Error(
      `isolated_runtime_unavailable: ${brokerTargetLabel(agent)} has no project root from which to spawn an isolated session`,
    );
  }

  const { harness, transport } = resolveCardlessSessionSpawnTarget(
    requestedHarness ?? baseEndpoint?.harness,
    {
      claudeTransport: process.env.OPENSCOUT_CLAUDE_CARDLESS_TRANSPORT ?? process.env.OPENSCOUT_CLAUDE_TRANSPORT,
      antigravityTransport: process.env.OPENSCOUT_ANTIGRAVITY_TRANSPORT,
      cwd: projectRoot,
    },
  );
  const sessionId = createRuntimeId("session");
  const launchArgs = launchArgsForCardlessSession(harness, invocation.execution);
  const definitionId = agent.definitionId || agent.id;
  const isolatedAgentName = `${definitionId}-isolated-${sessionId.slice(-8)}`;
  const crewRole = typeof invocation.metadata?.crewRole === "string" && isValidCrewKey(invocation.metadata.crewRole)
    ? normalizeCrewKey(invocation.metadata.crewRole)
    : undefined;
  const sessionEndpoint = buildCardlessSessionEndpoint({
    sessionId,
    handle: isolatedAgentName,
    displayName: `${agent.displayName} (isolated)`,
    transport,
    harness,
    cwd: projectRoot,
    projectRoot,
    nodeId,
    ...(invocation.execution?.model?.trim() ? { model: invocation.execution.model.trim() } : {}),
    ...(invocation.execution?.reasoningEffort?.trim()
      ? { reasoningEffort: invocation.execution.reasoningEffort.trim() }
      : {}),
    ...(invocation.execution?.placement ? { placement: invocation.execution.placement } : {}),
    ...(launchArgs.length > 0 ? { launchArgs } : {}),
    ...(crewRole ? { crewRole } : {}),
    viaCard: definitionId,
  });
  return {
    ...sessionEndpoint,
    id: `endpoint.${agent.id}.${sessionId}.${nodeId}.${transport}`,
    agentId: agent.id,
    metadata: {
      ...(sessionEndpoint.metadata ?? {}),
      source: "scout-isolated-agent-session",
      ...isolatedCodexPermissionMetadata(harness, baseEndpoint, invocation.execution?.permissionProfile),
      ...scoutbotIsolationMetadata(baseEndpoint, invocation.execution, launchArgs),
      cardless: false,
      isolatedExecution: true,
      definitionId,
      agentName: isolatedAgentName,
      runtimeInstanceId: sessionId,
      ...(invocation.executionResolution
        ? { executionResolution: invocation.executionResolution }
        : {}),
    },
  };
}

async function ensureBrokerActorForDelivery(actorId: string): Promise<void> {
  await conversationService.ensureActorForDelivery(actorId);
}

async function ensureBrokerDeliveryConversation(input: {
  requesterId: string;
  targetAgentId?: string;
  channel?: string;
}): Promise<ConversationDefinition> {
  return await conversationService.ensureDeliveryConversation(input);
}

async function reconcileStaleWorkingFlights(): Promise<void> {
  await flightLifecycleService.reconcileStaleWorkingFlights();
}

async function syncRegisteredLocalAgents(): Promise<void> {
  await localAgentSyncService.sync();
}

async function postConversationMessage(
  message: MessageRecord,
): Promise<{
  ok: true;
  message: MessageRecord;
  deliveries: DeliveryIntent[];
  forwarded?: true;
  authorityNodeId?: string;
  duplicate?: boolean;
}> {
  const result = await messageService.postConversationMessage(message);
  await settleOperatorQuestion(message);
  return result;
}

// Each host that holds a question to the operator keeps its own record of it,
// so a question asked on another host can be dismissed here, and an answer
// given on another host settles it here.
// Built once the task and permission services exist; asks before then get their card on the startup pass.
let decisionCardService: BrokerDecisionCardService | undefined;

async function recordOperatorQuestion(message: MessageRecord, signal: ScoutOperatorSignal): Promise<void> {
  // A need and a consult (an ask with a default) both wait on the operator, so
  // both get a record, which is where their decision card lives. FYIs do not.
  if (signal.kind === "notify" || runtime.collaborationRecord(`operator-question:${message.id}`)) return;
  const question = signal.kind === "need" ? signal.question : message.body;
  const requestKind = signal.kind === "need" ? signal.requestKind ?? "question" : "question";
  await recordCollaborationDurably({
    id: `operator-question:${message.id}`, kind: "question", state: "open", acceptanceState: "none",
    title: requestKind === "permission" ? "Permission request" : question,
    summary: question, createdById: message.actorId, askedById: message.actorId,
    ownerId: operatorActorId, nextMoveOwnerId: operatorActorId, conversationId: message.conversationId,
    createdAt: message.createdAt, updatedAt: message.createdAt,
    metadata: { operatorNeedMessageId: message.id, requestKind },
  });
  await decisionCardService?.register(message, signal);
}

async function settleOperatorQuestion(message: MessageRecord): Promise<void> {
  if (message.actorId !== operatorActorId || !message.replyToMessageId) return;
  // A progress or blocked reply keeps the ask open: "show me more" is not an answer.
  const completion = message.metadata?.completionReply as { kind?: string } | undefined;
  if (completion?.kind === "progress" || completion?.kind === "blocked") return;
  const record = runtime.collaborationRecord(`operator-question:${message.replyToMessageId}`);
  if (record?.kind === "question" && record.state === "open" && record.conversationId === message.conversationId) {
    const decisionAnswer = message.metadata?.decisionAnswer;
    await recordCollaborationDurably({ ...record, state: "closed", answer: message.body,
      answeredById: operatorActorId, answeredAt: message.createdAt, closedAt: message.createdAt,
      nextMoveOwnerId: undefined, updatedAt: message.createdAt,
      ...(decisionAnswer ? { metadata: { ...record.metadata, decisionAnswer } } : {}) });
  }
}

/** A message another host sent here: a question to the operator, or the operator's answer to one. */
async function trackMeshOperatorQuestion(message: MessageRecord): Promise<void> {
  const signal = brokerOperatorSignalSchema.safeParse(message.metadata?.operatorSignal);
  if (signal.success && message.actorId !== operatorActorId) {
    await recordOperatorQuestion(message, signal.data);
    return;
  }
  await settleOperatorQuestion(message);
}

async function postInvocationStatusMessage(
  invocation: InvocationRequest,
  flight: {
    id?: string;
    summary?: string;
    error?: string;
  },
): Promise<void> {
  // Terminal reports are already journaled with the outcome. Every legacy
  // failure callsite joins that outbox; it must not mint a second status message.
  if (flight.id) {
    const current = runtime.flight(flight.id);
    if (current?.state === "failed" || current?.state === "cancelled") {
      await terminalReportDeliveryService.deliver(current.id);
      return;
    }
  }
  await messageService.postInvocationStatusMessage(invocation, flight);
}

async function existingBrokerReplyForInvocation(
  invocation: InvocationRequest,
  agentId: string,
  sinceMs: number,
): Promise<MessageRecord | null> {
  return messageService.existingBrokerReplyForInvocation(invocation, agentId, sinceMs);
}

async function completeInvocationForBrokerReply(
  invocation: InvocationRequest,
  reply: MessageRecord,
): Promise<boolean> {
  return await messageService.completeInvocationForBrokerReply(invocation, reply);
}

function onlineConversationNotifyTargets(
  conversation: ConversationDefinition,
  requesterId: string,
): string[] {
  return messageService.onlineConversationNotifyTargets(conversation, requesterId);
}

async function probeExistingBroker() {
  try {
    const [health, node] = await Promise.all([
      requestScoutBrokerJson<{
        ok?: boolean;
        nodeId?: string;
        meshId?: string;
      }>(brokerControlUrl, "/health", { socketPath: brokerSocketPath }),
      requestScoutBrokerJson<NodeDefinition>(brokerControlUrl, "/v1/node", { socketPath: brokerSocketPath }),
    ]);

    if (!health.ok || !node.id) {
      return null;
    }

    return {
      nodeId: node.id,
      meshId: node.meshId ?? health.meshId,
      brokerUrl: node.brokerUrl ?? brokerUrl,
    };
  } catch {
    return null;
  }
}

async function handleCommand(command: ControlCommand): Promise<unknown> {
  return await commandService.execute(command);
}

async function handleInvocationRequest(
  payload: InvocationRequest & BrokerRouteTargetInput,
) {
  return await invocationDispatchService.handleInvocationRequest(payload);
}

async function acceptInvocationDurably(invocation: InvocationRequest, message?: MessageRecord, workItem?: import("./broker-work-item-store.js").DeliveryWorkItemResolution["pendingCreation"]): Promise<FlightRecord> {
  // A remote authority owns its conversation. Preserve the mesh forwarding
  // boundary; only local records can share this broker's atomic transaction.
  let receiptMessage: MessageRecord | undefined;
  if (message && meshForwardingService.authorityNodeForConversation(message.conversationId)) {
    await postConversationMessage(message);
    receiptMessage = message;
    message = undefined;
  }
  const { flight } = await invocationDispatchService.acceptInvocation(invocation, message, workItem, receiptMessage);
  return flight;
}

async function dispatchAcceptedInvocation(invocation: InvocationRequest): Promise<void> {
  const job = journal.getInvocationDispatchJobForInvocation(invocation.id);
  if (job) {
    await invocationDispatchService.runDispatchJob(job, invocation);
    return;
  }
  await invocationDispatchService.dispatchAcceptedInvocation(invocation);
}

async function failAcceptedInvocation(invocation: InvocationRequest, detail: string, rejection?: PeerRejectionRecord): Promise<void> {
  await invocationDispatchService.failAcceptedInvocation(invocation, detail, rejection);
}

const peerDelivery: PeerDeliveryWorker = createPeerDeliveryWorker({
  flightForInvocation: (id) => runtime.flightForInvocation(id),
  journal,
  snapshot: () => runtime.peek(),
  localNode: currentLocalNode,
  localNodeId: nodeId,
  nodeFor: (id) => runtime.node(id),
  buildForNode: reportedBuildForNode,
  agentFor: (id) => runtime.agent(id),
  invocationFor: (id) => knownInvocations.get(id),
  recordDelivery: recordDeliveryDurably,
  updateDeliveryStatus: updateDeliveryStatusDurably,
  recordDeliveryAttempt: recordDeliveryAttemptDurably,
  recordFlight: recordFlightDurably,
  failInvocation: failAcceptedInvocation,
  emit: (event) => controlStreams.streamEvent(event),
  peerFetch: daemonMeshPeerFetch,
});

const invocationDispatchService = new BrokerInvocationDispatchService({
  nodeId,
  runtime,
  createId: createRuntimeId,
  syncRegisteredLocalAgentsIfChanged,
  resolveInvocationTarget,
  recordScoutDispatch: recordScoutDispatchDurably,
  recordInvocation: recordInvocationDurably,
  recordInvocationDispatchJob: recordInvocationDispatchJobDurably,
  recordInvocationDispatchJobIf: durableRecords.recordInvocationDispatchJobIf,
  applyProjectedEntries,
  recordFlight: recordFlightDurably,
  postInvocationStatusMessage,
  describeRemoteAuthorityIssue: (agent, authorityNode) =>
    meshForwardingService.describeRemoteAuthorityIssue(agent, authorityNode),
  describeUnavailableInvocationTarget: (snapshot, agent, targetSessionId) =>
    unavailableTargetService.describe(snapshot, agent, targetSessionId),
  buildUnavailableDispatchEnvelope: (askedLabel, unavailable) =>
    unavailableTargetService.buildEnvelope(askedLabel, unavailable),
  enqueuePeerInvocation: async (invocation, authorityNode) => {
    await peerDelivery.enqueue(invocation, authorityNode);
  },
  launchLocalInvocation: (invocation) => {
    const endpoint = externalSessionService.endpointFor(invocation);
    if (!endpoint) { localInvocationService.launch(invocation); return; }
    void externalSessionService.dispatch(invocation, endpoint).catch(async (error) => {
      await transitionInvocation(invocation.id, { state: "failed", error: error instanceof Error ? error.message : "external_dispatch_failed", completedAt: Date.now() });
    }).catch((error) => console.error("[openscout-runtime] external session dispatch failed", error));
  },
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message, detail) => console.error(message, detail),
});

const dispatchRecoveryService = new BrokerDispatchRecoveryService({
  // Read-only view: recovery reads flights per job and must not copy the registry each time.
  runtimeSnapshot: () => runtime.peek(),
  durableFlight: id => journal.getFlight(id),
  dispatchJobs: () => journal.listRecoverableInvocationDispatchJobs({ limit: 5000 }),
  dispatchJobForInvocation: (invocationId) => journal.getInvocationDispatchJobForInvocation(invocationId),
  invocationFor: (invocationId) => knownInvocations.get(invocationId),
  isInvocationActive: isInvocationDispatchActive,
  runDispatchJob: (job, invocation) => invocationDispatchService.runDispatchJob(job, invocation),
  requeueDispatchJob: (job, invocation, flight) => invocationDispatchService.requeueDispatchJob(job, invocation, flight),
  dispatchAcceptedInvocation: (invocation) => invocationDispatchService.dispatchAcceptedInvocation(invocation),
  currentFlightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
  settleSupersededFlight: async (flight, current) => Boolean(await cancelSupersededFlight(flight.id,
    `Superseded by flight ${current.id}; this placeholder never ran and will not run.`)),
  expireDeferredDispatch,
  endpointWakeKey: (agentId) => {
    const view = runtime.peek();
    const endpoints = Object.values(view.endpoints).filter((endpoint) => endpoint.agentId === agentId)
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((endpoint) => registrySubstanceKey("endpoint", endpoint));
    return [registrySubstanceKey("agent", view.agents[agentId]), registrySubstanceKey("actor", view.actors[agentId]), ...endpoints].join("\n");
  },
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
});

runtime.subscribe(event => {
  if (event.kind !== "flight.updated") return;
  const flight = event.payload.flight;
  if (runtime.flightForInvocation(flight.invocationId)?.id === flight.id) dispatchRecoveryService.noteCurrentFlight(flight);
});

const channelInviteService = new BrokerChannelInviteService({
  runtime,
  updateConversation: durableRecords.updateConversation,
});

const commandService = new BrokerCommandService({
  runtime,
  channelInvites: channelInviteService,
  mesh: meshForwardingService,
  upsertNode: upsertNodeDurably,
  upsertActor: upsertActorDurably,
  upsertAgent: upsertAgentDurably,
  persistEndpoint,
  upsertConversation: upsertConversationDurably,
  upsertBinding: upsertBindingDurably,
  recordCollaboration: recordCollaborationDurably,
  appendCollaborationEvent: appendCollaborationEventDurably,
  recordMessage: recordMessageDurably,
  applyProjectedEntries,
  reconcileStaleLocalDeliveries,
  acceptAndDispatchInvocation: (invocation, options) =>
    invocationDispatchService.acceptAndDispatch(invocation, options),
  log: (message) => console.log(message),
});

function agentDisplayNameFor(actorId: string): string | undefined {
  const snapshot = runtime.peek();
  const name = brokerActorDisplayName(snapshot, actorId);
  return name !== actorId ? name : snapshot.agents[actorId]?.handle ?? snapshot.actors[actorId]?.handle;
}

const operatorAttentionService = new BrokerOperatorAttentionService({
  publishEphemeralEvent: publishEphemeralRuntimeEvent,
  permissionAlertState: (id) => permissionService.alertState(id),
  nodeId,
  systemActorId: systemActor.id,
  operatorActorId,
  createId: createRuntimeId,
  ensureBrokerActorForDelivery,
  ensureBrokerDeliveryConversation,
  conversationById: (conversationId) => runtime.conversation(conversationId),
  messageVisibilityForConversation,
  postConversationMessage,
  broadcastApnsAlertToActiveMobileDevices,
  agentDisplayName: (actorId) => agentDisplayNameFor(actorId),
  agentRosterCode: (actorId) => {
    const entry = agentRosterService?.entry(actorId);
    return entry ? rosterNumberText(entry.number) : null;
  },
  agentHarness: (actorId) => {
    const endpoints = Object.values(runtime.peek().endpoints).filter((endpoint) => endpoint.agentId === actorId);
    return (endpoints.find((endpoint) => endpoint.preferred) ?? endpoints[0])?.harness ?? null;
  },
  warn: (message) => console.warn(message),
  log: (message) => console.log(message),
});

/**
 * Escalation signals: they read each session's history (fetched files,
 * secret reads, untrusted inputs, hosts, pushes, denials), seeded from the
 * last week of the record so a restart keeps its memory.
 */
const permissionSignals = new PermissionSignals({ policyPath: continuationPolicyPath() });
const firstSeenPermissions = new FirstSeenPermissionTracker();
configureAcpPermissionSignals(permissionSignals);
try {
  const recentAudit = readContinuationAudit(undefined, Date.now() - 30 * 24 * 3_600_000);
  permissionSignals.seed(recentAudit.filter((entry) => entry.at >= Date.now() - 7 * 24 * 3_600_000));
  firstSeenPermissions.seed(recentAudit);
} catch (error) {
  console.warn(`[openscout-runtime] permission signals could not read the record: ${error instanceof Error ? error.message : String(error)}`);
}

/** A held call's card names the signal in one line, and where the untrusted input came from. */
function withSignalLine(view: AgentNotificationView, verdict: Record<string, unknown> | undefined): AgentNotificationView {
  const line = typeof verdict?.signalLine === "string" ? verdict.signalLine : null;
  if (!line) return view;
  const source = typeof verdict?.signalSource === "string" ? verdict.signalSource : null;
  const why = source && !line.includes(source) ? `${line}. Untrusted input: ${source}.` : line;
  if (view.view === "turn.approve.command" || view.view === "turn.approve.tool") return { ...view, why };
  if (view.view === "turn.approve.edit") return { ...view, summary: why };
  return view;
}

/** "Decided without you": what a deputy or a lapsed window settled in the operator's place. */
const deputyLedger = new DeputyLedger();
const deputyEvaluator = new DeputyEvaluator();
function recordDeputyDecision(build: () => Parameters<DeputyLedger["record"]>[0] | null): void {
  try {
    const entry = build();
    if (entry) deputyLedger.record(entry);
  } catch (error) {
    console.warn(`[openscout-runtime] deputy ledger write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function findActiveInvocationForSession(sessionId: string, harness?: string) {
  return findActivePermissionInvocation(sessionId, harness, {
    nodeId,
    snapshot: runtime.peek(),
    current: id => runtime.flightForInvocation(id),
    invocation: id => knownInvocations.get(id),
  });
}

const permissionService = new BrokerPermissionService({
  conversationForSession: sessionId => conversationIdForSession(runtime.peek(), sessionId),
  invocationForSession: findActiveInvocationForSession,
  operatorId: operatorActorId,
  nodeId,
  createId: () => createRuntimeId("permission"),
  supervisor: (prompt, invocation) => {
    const policy = loadContinuationPolicy();
    return decidePermissionSupervisor(prompt, policy, permissionSignals,
      invocation ? chainGrantForAgents(policy, [invocation.targetAgentId]) : undefined);
  },
  consultDeputy: input => consultLiveDeputy(input, {
    runtime, nodeId,
    isLive: endpoint => localEndpointCanReceive(endpoint, isLocalAgentEndpointAlive),
    dispatch: invocationDispatchService.acceptAndDispatch,
  }),
  log: (entry) => {
    auditPermissionDecision(entry);
    recordDeputyDecision(() => deputyLedgerEntryForPermission(entry, id => {
      const invocation = knownInvocations.get(id);
      return invocation ? invocationWorkId(invocation) : undefined;
    }));
  },
  warn: (message) => console.warn(message),
  record: recordCollaborationDurably,
  read: id => { const record = runtime.collaborationRecord(id); return record?.kind === "question" ? record : undefined; },
  requests: () => Object.values(runtime.peek().collaborationRecords)
    .filter((record): record is QuestionRecord => record.kind === "question" && record.state === "open"),
  flight: id => runtime.flightForInvocation(id),
  localInvocation: id => {
    const invocation = knownInvocations.get(id);
    return Boolean(invocation) && (invocation?.targetNodeId ?? nodeId) === nodeId;
  },
  // A native session's request has no tmux pane to rebind: its hook went with the old runtime.
  reattach: request => request.native ? Promise.resolve({ sessionOpen: false }) : reattachTmuxPermission(request),
  transition: (id, state, requestId, detail) => transitionInvocation(id,
    permissionWaitPatch(runtime.flightForInvocation(id), state, requestId, operatorActorId, Date.now(), detail)),
  // A harness dialog, not a question an agent put to the operator: it reads
  // and rings as a permission request, and a tap opens the request.
  notify: (invocation, record, prompt) => {
    const flightId = runtime.flightForInvocation(invocation.id)?.id;
    if (prompt.sessionId && prompt.harness) mcpEvents?.observeSession({ host: nodeId, harness: prompt.harness,
      sessionId: prompt.sessionId, state: "waiting_for_approval", flightId });
    const context = shapeAttentionContext(invocation.task, "task");
    let view = prompt.view ?? permissionDialogView(prompt.text);
    if (!prompt.view && context) {
      if (view.view === "turn.approve.command" && !view.why) view.why = context.text;
      if (view.view === "turn.approve.edit") view.summary = context.text;
    }
    view = withSignalLine(view, record.metadata?.permissionVerdict as Record<string, unknown> | undefined);
    operatorAttentionService.queuePermissionRequest({
      view,
      ...(prompt.harness ? { agentHarness: prompt.harness } : {}),
      ...(prompt.decisions.includes("project") ? { canAlwaysAllow: true } : {}),
      requestId: record.id, text: prompt.text, agentId: invocation.targetAgentId, requesterNodeId: nodeId,
      projectRoot: prompt.projectRoot, sessionId: prompt.sessionId, createdAt: record.createdAt,
      ...(invocation.conversationId ? { conversationId: invocation.conversationId } : {}),
      ...(invocation.messageId ? { messageId: invocation.messageId } : {}),
      ...(flightId ? { flightId } : {}),
      invocationId: invocation.id,
    });
  },
});
configureManagedPermissionHandler((invocation, prompt) =>
  permissionService.wait(withSwarmDeputy(invocation, runtime, operatorActorId), prompt));

/** The flight a session was working on when a call of its was refused: a late note may be about one that has finished. */
function flightForSessionAt(sessionId: string, at: number): FlightRecord | null {
  const flights = runtime.peek().flights;
  const active = flights[findActiveInvocationForSession(sessionId)?.flightId ?? ""];
  if (active && (active.startedAt ?? 0) <= at) return active;
  return Object.values(flights)
    .filter((flight) => (flight.startedAt ?? 0) <= at && flightSessionTrace(flight).some((entry) => entry.sessionId === sessionId))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0] ?? null;
}

const permissionRefusals = new PermissionRefusalReporter({
  flightFor: flightForSessionAt,
  updateFlight: (flightId, refusals) => durableStore.runWrite(async () => {
    const flight = journal.getFlight(flightId) ?? runtime.peek().flights[flightId];
    if (!flight) return;
    const updated: FlightRecord = { ...flight, metadata: { ...flight.metadata, permissionRefusals: refusals(flight) } };
    await durableStore.commitEntries({ kind: "flight.record", flight: updated, preserveCurrent: true }, async () => {
      await runtime.upsertFlight(updated, { preserveCurrent: true });
    });
  }),
  agentName: (actorId) => agentDisplayNameFor(actorId)?.trim() || nativeActorName(actorId) || "An agent",
  notify: ({ refusal, text, agentId, flight }) => operatorAttentionService.recordPermissionRefused({
    text, agentId, sessionId: refusal.sessionId, projectRoot: refusal.cwd, refusedBy: refusal.refusedBy === "rule" ? "rule" : "scout",
    ...(flight ? { flightId: flight.id } : {}), ...(refusal.requestId ? { requestId: refusal.requestId } : {}),
  }),
  audit: (refusal, agentId) => writeAudit({ ...permissionRefusalAuditEntry(refusal), ...auditAgent(agentId) }),
  warn: (message) => console.warn(message),
});

/** Claude Code permission dialogs and native Antigravity questions. */
const permissionClassifier = new PermissionClassifier({
  warn: (message) => console.warn(message),
});
const nativePermissions = new NativePermissionRequests({
  permissions: permissionService,
  createId: () => createRuntimeId("permission"),
  onRefused: (refusal) => { void permissionRefusals.report(refusal); },
  supervisor: (ask) => {
    const policy = loadContinuationPolicy();
    return decideNativeToolSupervisor({
      projectRoot: ask.cwd,
      cwd: ask.cwd,
      toolName: ask.toolName,
      toolInput: ask.toolInput,
      sessionId: `native:${ask.harness}:${ask.sessionId}`,
    }, policy, permissionSignals, chainGrantForSession(policy, ask.sessionId));
  },
  // Re-read before a delayed approval applies: a chain grant revoked meanwhile no longer covers it.
  recheckAutoAllow: (ask) => {
    const policy = loadContinuationPolicy();
    return decideNativeToolSupervisor({
      projectRoot: ask.cwd,
      cwd: ask.cwd,
      toolName: ask.toolName,
      toolInput: ask.toolInput,
      sessionId: `native:${ask.harness}:${ask.sessionId}`,
    }, policy, undefined, chainGrantForSession(policy, ask.sessionId))?.act === "continue";
  },
  reviewAutoContinue: async (ask, verdict) => {
    const policy = loadContinuationPolicy();
    const delayMs = policy.autoApplyDelayMs ?? 0;
    const useClassifier = policy.classifier ? policy.classifier.enabled : Boolean(policy.jevClassifier);
    if (delayMs === 0 && !useClassifier) return { mode: "allow_now" };
    // Explicit operator allow rules always run at 0ms without LLM or countdown.
    if (verdict.list === "allow") return { mode: "allow_now" };
    const command = describeNativeToolInput(ask.toolInput);
    const firstSeen = !firstSeenPermissions.hasSeen({
      projectRoot: ask.cwd,
      tool: ask.toolName,
      command,
    });
    // Already-approved shapes with known non-publish deterministic risk skip classifier & delay.
    if (!firstSeen && verdict.risk !== "unknown" && verdict.risk !== "publish") return { mode: "allow_now" };
    if (useClassifier) {
      const outcome = await permissionClassifier.classifyDetailed({
        harness: ask.harness,
        toolName: ask.toolName,
        command: command ?? null,
        summary: verdict.reason,
        projectRoot: ask.cwd,
        risk: verdict.risk,
        firstSeen,
        ...(verdict.rule ? { rule: verdict.rule } : {}),
      });
      if (outcome.classification) {
        const classified = outcome.classification;
        if (classified.bucket === "routine") return { mode: "allow_now", classifier: classified };
        if (classified.bucket === "hold") return { mode: "hold", classifier: classified };
        return { mode: "delay", delayMs: delayMs || DEFAULT_AUTO_APPLY_DELAY_MS, classifier: classified };
      }
      if (delayMs > 0) return { mode: "delay", delayMs, ...(outcome.fallback ? { classifierFallback: outcome.fallback } : {}) };
      return { mode: "allow_now", ...(outcome.fallback ? { classifierFallback: outcome.fallback } : {}) };
    }
    return delayMs > 0 ? { mode: "delay", delayMs } : { mode: "allow_now" };
  },
  onSupervisorDecision: (ask, verdict, telemetry) => {
    // Audited only when Scout actually returns an immediate allow or deny to the hook
    // (never when a continue verdict is deferred during flap-breaker cooldown).
    auditSupervisorAnswer({
      backend: `native:${ask.harness}`, outcome: verdict.act === "deny" ? "denied" : "sent", sessionId: ask.sessionId, projectRoot: ask.cwd,
      tool: ask.toolName, command: describeNativeToolInput(ask.toolInput), verdict, agentId: `native:${ask.harness}:${ask.sessionId}`,
      ...(telemetry?.classifier ? { classifier: telemetry.classifier } : {}),
      ...(telemetry?.classifierFallback ? { classifierFallback: telemetry.classifierFallback } : {}),
    });
  },
  // Structured Claude PermissionRequest hooks own Scout-launched Claude sessions too
  // (superseding tmux pane scraping); never skip them as `scout_managed`.
  notify: ({ requestId, prompt, actorId, view }) => {
    const active = prompt.sessionId ? findActiveInvocationForSession(prompt.sessionId, prompt.harness) : null;
    if (prompt.sessionId && prompt.harness) mcpEvents?.observeSession({ host: nodeId, harness: prompt.harness,
      sessionId: prompt.sessionId, state: "waiting_for_approval", ...(active?.flightId ? { flightId: active.flightId } : {}) });
    const verdict = runtime.collaborationRecord(requestId)?.metadata?.permissionVerdict as Record<string, unknown> | undefined;
    operatorAttentionService.queuePermissionRequest({
      requestId, text: prompt.text, view: withSignalLine(view, verdict), agentId: actorId, requesterNodeId: nodeId,
      // A call an escalation signal held gets no always-allow: the next one should reach the operator too.
      ...(prompt.decisions.includes("project") && typeof verdict?.signal !== "string" ? { canAlwaysAllow: true } : {}),
      projectRoot: prompt.projectRoot, sessionId: prompt.sessionId, createdAt: Date.now(),
      ...(active?.conversationId ? { conversationId: active.conversationId } : {}),
      ...(active?.flightId ? { flightId: active.flightId } : {}),
      ...(active?.invocationId ? { invocationId: active.invocationId } : {}),
    });
  },
  notifyQuestion: ({ itemId, ask, actorId, view }) => {
    mcpEvents?.observeSession({ host: nodeId, harness: ask.harness, sessionId: ask.sessionId, state: "waiting_for_approval" });
    operatorAttentionService.queueNativeQuestion({
      itemId,
      view,
      agentId: actorId,
      agentHarness: ask.harness,
      requesterNodeId: nodeId,
      projectRoot: ask.cwd,
      sessionId: ask.sessionId,
      createdAt: Date.now(),
    });
  },
});
configureNativePermissionWaitChecker((sessionId) => nativePermissions.hasPendingForSession(sessionId));

let supervisorAnswers = 0;

/** The agent a line names: its id and, when the runtime knows one, its display name. */
function auditAgent(actorId: string | undefined): { agentId?: string; agentName?: string } {
  if (!actorId) return {};
  const name = agentDisplayNameFor(actorId)?.trim() || nativeActorName(actorId) || undefined;
  return { agentId: actorId, ...(name && name !== actorId ? { agentName: name } : {}) };
}

function writeAudit(entry: ContinuationAuditEntry): void {
  try {
    appendContinuationAudit(entry);
  } catch (error) {
    console.warn(`[openscout-runtime] continuation audit write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The signal a call raised: its name, its line, its untrusted source, and whether it caused the ask. */
/** The operator who made the chain grant behind a decision, and the chain it came through. */
function auditChain(verdict: { chain?: unknown; grantedBy?: unknown } | undefined): Partial<ContinuationAuditEntry> {
  const chain = verdict?.chain;
  if (chain && typeof chain === "object" && !Array.isArray(chain)) {
    const value = chain as { grantedBy?: unknown; path?: unknown };
    if (typeof value.grantedBy !== "string" || !Array.isArray(value.path)) return {};
    return { grantedBy: value.grantedBy, chain: value.path.filter((item): item is string => typeof item === "string") };
  }
  // A verdict kept on the record holds the chain as one line.
  if (typeof chain === "string" && typeof verdict?.grantedBy === "string") return { grantedBy: verdict.grantedBy, chain: chain.split(" > ") };
  return {};
}

/** Live delegation state for chain grants: read at each request, never cached. */
function chainView(): ChainView {
  const view = runtime.peek();
  return { flights: Object.values(view.flights), endpoints: Object.values(view.endpoints) };
}

/** The chain grant covering a request from any of these agents: the shortest chain wins. */
function chainGrantForAgents(policy: ContinuationPolicyFile, agentIds: readonly string[], view: ChainView = chainView()): ChainGrantMatch | undefined {
  if (!policy.chains?.length) return undefined;
  const now = Date.now();
  let best: ChainGrantMatch | undefined;
  for (const agentId of agentIds) {
    const match = findChainGrant(policy.chains, view, agentId, now);
    if (match && (!best || match.path.length < best.path.length)) best = match;
  }
  return best;
}

/**
 * The orchestrator a chain grant names: an agent id, a unique handle or name,
 * or a session id it runs in. The grant ends with the session found here.
 */
function resolveChainAgent(reference: string): { agentId: string; sessionId?: string } | null {
  const view = runtime.peek();
  const endpoints = Object.values(view.endpoints);
  const liveSessions = (agentId: string) => [...new Set(endpoints
    .filter(endpoint => endpoint.agentId === agentId && endpoint.state !== "offline" && endpoint.sessionId)
    .map(endpoint => endpoint.sessionId!))];
  const withSession = (agentId: string) => {
    const sessions = liveSessions(agentId);
    return sessions.length === 1 ? { agentId, sessionId: sessions[0]! } : { agentId };
  };
  if (view.agents[reference] || endpoints.some(endpoint => endpoint.agentId === reference)) return withSession(reference);
  const bySession = agentsForSession(chainView(), reference);
  if (bySession.length === 1) return { agentId: bySession[0]!, sessionId: reference };
  const name = reference.replace(/^@/, "").toLowerCase();
  const named = Object.values(agentDirectory(view.agents)).filter(agent =>
    [agent.handle, agent.selector, agent.displayName].some(value => typeof value === "string" && value.replace(/^@/, "").toLowerCase() === name));
  return named.length === 1 ? withSession(named[0]!.id) : null;
}

/** Stops a chain: cancels the active flights its agents run for each other, and interrupts their sessions. */
async function stopPermissionChain(grant: ChainGrant): Promise<{ cancelled: string[]; failed: string[] }> {
  const members = new Set(chainMembers(grant, chainView()));
  const flights = Object.values(runtime.peek().flights).filter(flight => !isTerminalFlightState(flight.state)
    && members.has(flight.targetAgentId) && (members.has(flight.requesterId) || flight.targetAgentId === grant.agentId));
  const cancelled: string[] = [];
  const failed: string[] = [];
  for (const flight of flights) {
    const ok = await cancelWorkPlanFlight(flight.id, `The operator stopped the chain of ${grant.agentId}.`).catch(() => false);
    (ok ? cancelled : failed).push(flight.id);
  }
  return { cancelled, failed };
}

/** A native hook knows only its harness session: the agents registered on that session ask through it. */
function chainGrantForSession(policy: ContinuationPolicyFile, sessionId: string): ChainGrantMatch | undefined {
  if (!policy.chains?.length) return undefined;
  const view = chainView();
  return chainGrantForAgents(policy, agentsForSession(view, sessionId), view);
}

function auditSignal(verdict: { signal?: unknown; signalLine?: unknown; signalSource?: unknown; held?: unknown } | undefined): Partial<ContinuationAuditEntry> {
  if (typeof verdict?.signal !== "string") return {};
  return {
    signal: verdict.signal,
    ...(typeof verdict.signalLine === "string" ? { signalLine: verdict.signalLine } : {}),
    ...(typeof verdict.signalSource === "string" ? { signalSource: verdict.signalSource } : {}),
    ...(verdict.held === true || verdict.held === "true" ? { held: true } : {}),
  };
}

/** The Scout safety holds an operator allow lifted, and the label the record shows for it. */
function auditOverrides(overrides: string[] | undefined): Partial<ContinuationAuditEntry> {
  return overrides?.length ? { overrides } : {};
}

/** Live ephemeral firehose signal over `control.events` for paired iPad/iPhone stores. */
function emitMobileSignal(payload: {
  signal: "permission.asked" | "permission.resolved" | "permission.auto_allowed" | "agent.state" | "post.published" | "desk.updated";
  requestId?: string;
  sessionId?: string;
  agentId?: string;
  project?: string;
  tool?: string;
  command?: string | null;
  decision?: "approved" | "asked" | "denied" | "closed" | "answered";
  via?: string;
  rule?: string;
  firstSeen?: boolean;
  label?: string;
}): void {
  const at = Date.now();
  publishControlEvent({
    id: createRuntimeId("msig"),
    kind: "mobile.signal",
    ts: at,
    actorId: operatorActorId,
    nodeId,
    payload: { ...payload, at },
  });
}

/** One audit line per decision on a permission record: asked, answered, approved, denied or closed. */
function compactAuditClassifier(raw: unknown): { provider: string; model: string; bucket: "routine" | "reviewable" | "hold"; confidence: number; latencyMs: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  const bucket = c.bucket ?? c.verdict;
  if (typeof c.provider !== "string" || typeof c.model !== "string"
    || (bucket !== "routine" && bucket !== "reviewable" && bucket !== "hold")
    || typeof c.confidence !== "number" || typeof c.latencyMs !== "number") {
    return undefined;
  }
  return {
    provider: c.provider,
    model: c.model,
    bucket,
    confidence: c.confidence,
    latencyMs: c.latencyMs,
  };
}

function auditPermissionDecision(entry: PermissionDecisionLog): void {
  const request = entry.record.metadata?.permissionRequest as { sessionId?: string; projectRoot?: string; decisions?: string[]; decisionLabels?: Record<string, string>; native?: { harness?: string; tool?: string; display?: unknown }; classifier?: unknown } | undefined;
  const classifierAudit = compactAuditClassifier(request?.classifier);
  const kept = entry.record.metadata?.permissionVerdict as Partial<Record<"rule" | "list" | "ruleScope" | "overrides" | "risk" | "grant" | "reason" | "signal" | "signalLine" | "signalSource" | "held" | "grantedBy" | "chain", string>> | undefined;
  const verdict = entry.verdict;
  const native = request?.native;
  const prompt = entry.prompt?.text ?? entry.record.summary ?? "";
  const display = native?.display as { command?: unknown; target?: unknown } | undefined;
  const shown = typeof display?.command === "string" ? display.command : typeof display?.target === "string" ? display.target : null;
  const command = native ? shown : permissionPromptCommand(prompt);
  const outcome = entry.decision === "asked" ? "asked"
    : entry.decision === "closed" ? "closed"
    : entry.delivered === false ? "failed" : "sent";
  const toolName = native?.tool ?? permissionPromptTool(prompt);
  // An adapter can explicitly withhold an ambiguous call from automatic evaluation.
  // Do not attribute that request to the default mode, even when Turbo is on or when it closes.
  const missing = (entry.decision === "asked" || entry.decision === "closed") && !verdict && !kept && !classifierAudit;
  const { rule: ruleName, list } = entry.via === "deputy"
    ? { rule: `deputy:${entry.deputyId ?? "lead"}`, list: "deputy" }
    : entry.decision === "answered" ? { rule: "operator", list: "operator" }
    : missing ? NO_PERMISSION_VERDICT
    : { rule: verdict?.rule ?? kept?.rule ?? "mode:default", list: verdict?.list ?? kept?.list ?? "mode" };
  writeAudit({
    at: Date.now(), outcome, decision: entry.decision, backend: native?.harness ? `native:${native.harness}` : "managed",
    requestId: entry.requestId,
    ...(request?.decisions ? { choices: request.decisions } : {}),
    ...(request?.decisionLabels ? { choiceLabels: request.decisionLabels } : {}),
    ...(request?.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request?.projectRoot ? { projectRoot: request.projectRoot } : {}),
    tool: toolName,
    ...(entry.answer ? { answer: entry.answer } : {}),
    ...(entry.via ? { via: entry.via } : {}),
    rule: ruleName,
    list,
    ...((verdict?.ruleScope ?? kept?.ruleScope) ? { ruleScope: verdict?.ruleScope ?? kept?.ruleScope } : {}),
    ...(entry.decision === "answered" ? {} : auditOverrides(verdict?.overrides ?? kept?.overrides?.split(", "))),
    ...auditSignal(verdict ?? kept),
    ...(entry.decision === "answered" ? {} : auditChain(verdict ?? kept)),
    ...(classifierAudit ? { classifier: classifierAudit } : {}),
    ...auditAgent(entry.record.askedById ?? entry.record.createdById),
    level: verdict?.level ?? "ask", grant: verdict?.grant ?? kept?.grant ?? "default",
    command: command ? command.slice(0, 500) : null, risk: verdict?.risk ?? kept?.risk ?? "unknown",
    keys: null, source: "rules",
    reason: missing && entry.prompt?.supervisorVerdict === null
      ? "The harness request could not be matched to a verified tool and its inputs."
      : entry.reason,
  });
  const signalKind = entry.decision === "asked"
    ? "permission.asked"
    : entry.decision === "approved"
      ? "permission.auto_allowed"
      : "permission.resolved";
  emitMobileSignal({
    signal: signalKind,
    requestId: entry.requestId,
    ...(request?.sessionId ? { sessionId: request.sessionId } : {}),
    ...(entry.record.askedById ?? entry.record.createdById ? { agentId: entry.record.askedById ?? entry.record.createdById } : {}),
    ...(request?.projectRoot ? { project: request.projectRoot } : {}),
    ...(toolName ? { tool: toolName } : {}),
    command: command ? command.slice(0, 240) : null,
    decision: entry.decision,
    ...(entry.via ? { via: entry.via } : {}),
    rule: ruleName,
  });
  if (entry.decision === "answered" || entry.decision === "denied" || entry.decision === "closed") {
    if (request?.sessionId && request.native?.harness) mcpEvents?.observeSession({ host: nodeId,
      harness: request.native.harness, sessionId: request.sessionId, state: "working" });
    operatorAttentionService.queuePermissionResolvedNotice({
      requestId: entry.requestId,
      ...(request?.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request?.projectRoot ? { projectRoot: request.projectRoot } : {}),
      ...(entry.via ? { via: entry.via } : {}),
    });
  }
  if (entry.decision === "approved" && entry.delivered !== false) {
    countSupervisorAnswer("managed", undefined, entry.reason);
    firstSeenPermissions.observeAutoAllow({
      projectRoot: request?.projectRoot,
      tool: toolName,
      command,
    });
  }
  // The operator's answer is what the session then did: an approval teaches its hosts and pushes, a denial counts toward a burst.
  if (entry.decision === "answered" && request?.sessionId && request.projectRoot) {
    const call = signalCallFor({ projectRoot: request.projectRoot, tool: toolName, command });
    const session = native?.harness ? `native:${native.harness}:${request.sessionId}` : request.sessionId;
    if (call) permissionSignals.observe(session, call, entry.answer === "deny" ? "denied" : "approved");
    if (entry.delivered !== false && (entry.answer === "once" || entry.answer === "project" || entry.answer === "user")) {
      firstSeenPermissions.observeAutoAllow({
        projectRoot: request.projectRoot,
        tool: toolName,
        command,
      });
    }
  }
}

/** One audit line per permission the supervisor answered without the operator. */
function auditSupervisorAnswer(input: {
  backend: string;
  outcome: "sent" | "failed" | "denied";
  requestId?: string;
  sessionId: string;
  projectRoot: string;
  tool?: string;
  command: string | null;
  verdict: PermissionSupervisorVerdict;
  agentId?: string;
  classifier?: unknown;
  classifierFallback?: string;
}): void {
  const classifierAudit = compactAuditClassifier(input.classifier);
  const observed = input.outcome === "sent" && input.verdict.act === "continue"
    ? firstSeenPermissions.observeAutoAllow({
      projectRoot: input.projectRoot,
      tool: input.tool,
      command: input.command,
    })
    : null;
  writeAudit({
    at: Date.now(), outcome: input.outcome, decision: input.verdict.act === "deny" ? "denied" : "approved",
    via: "watcher", backend: input.backend,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    sessionId: input.sessionId, projectRoot: input.projectRoot,
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.verdict.rule ? { rule: input.verdict.rule } : {}),
    ...(input.verdict.list ? { list: input.verdict.list } : {}),
    ...(input.verdict.ruleScope ? { ruleScope: input.verdict.ruleScope } : {}),
    ...auditOverrides(input.verdict.overrides),
    ...auditChain(input.verdict),
    ...auditSignal(input.verdict),
    ...(observed?.firstSeen ? { firstSeen: true } : {}),
    ...(classifierAudit ? { classifier: classifierAudit } : {}),
    ...(input.classifierFallback ? { classifierFallback: input.classifierFallback } : {}),
    ...auditAgent(input.agentId),
    level: input.verdict.level ?? "ask", grant: input.verdict.grant,
    command: input.command ? input.command.slice(0, 500) : null, risk: input.verdict.risk,
    keys: null, source: "rules", reason: input.verdict.reason,
  });
  if (input.outcome === "sent") {
    emitMobileSignal({
      signal: "permission.auto_allowed",
      ...(input.requestId ? { requestId: input.requestId } : {}),
      sessionId: input.sessionId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      project: input.projectRoot,
      ...(input.tool ? { tool: input.tool } : {}),
      command: input.command ? input.command.slice(0, 240) : null,
      decision: "approved",
      via: "watcher",
      rule: input.verdict.rule ?? input.verdict.reason,
      ...(observed?.firstSeen ? { firstSeen: true } : {}),
      ...(observed?.label ? { label: observed.label } : {}),
    });
    countSupervisorAnswer(input.backend, input.tool, input.verdict.reason);
  }
}

function countSupervisorAnswer(backend: string, tool: string | undefined, reason: string): void {
  supervisorAnswers += 1;
  console.log(`[openscout-runtime] permission supervisor answered for you (${supervisorAnswers} since start): ${backend} ${tool ?? ""} ${reason}`.replace(/\s+/g, " "));
}

function describeNativeToolInput(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  for (const key of ["CommandLine", "command", "url", "URL", "Path", "file_path", "TargetFile", "path", "notebook_path", "pattern", "query", "prompt"]) {
    if (typeof record[key] === "string" && (record[key] as string).trim()) return record[key] as string;
  }
  const keys = Object.keys(record).sort();
  if (keys.length === 0) return null;
  try {
    const compact = JSON.stringify(Object.fromEntries(keys.map((k) => [k, record[k]])));
    return compact && compact !== "{}" ? compact.slice(0, 500) : null;
  } catch {
    return null;
  }
}

/** A restart loses every live permission waiter. Rebind each request to its session, or settle it. */
function reconcilePermissionRequests(reason: "startup" | "periodic"): void {
  if (shuttingDown) return;
  permissionService.reconcile()
    .then(({ adopted, closed, failed }) => {
      if (adopted.length || closed.length) {
        console.log(`[openscout-runtime] ${reason} permission reconcile ${JSON.stringify({ adopted, closed })}`);
      }
      if (failed.length) console.warn(`[openscout-runtime] ${reason} permission reconcile left open ${JSON.stringify(failed)}`);
    })
    .catch((error) => {
      console.error(`[openscout-runtime] ${reason} permission reconcile failed:`, error);
    });
}

const unavailableTargetService = new BrokerUnavailableTargetService({
  nodeId,
  verifiedLaunchRoute: (agent, endpoint) => {
    if (agent.authorityNodeId !== nodeId || !endpoint || endpoint.nodeId !== nodeId) return null;
    const managed = endpoint.metadata?.source === "local-session" && endpoint.metadata?.managedByScout === true;
    const configured = agent.metadata?.source === "relay-agent-registry" || agent.metadata?.source === "project-inferred";
    if (!managed && !(configured && agent.wakePolicy !== "manual")) return null;
    if (endpoint.transport !== "tmux" && !isDirectLocalAgentTransport(endpoint.transport)) return null;
    const projectRoot = endpoint.projectRoot ?? endpoint.cwd;
    if (!projectRoot) return null;
    try { if (!statSync(projectRoot).isDirectory()) return null; } catch { return null; }
    if (!areHarnessBinariesAvailable({ harness: endpoint.harness, transport: endpoint.transport })) return null;
    const resumesSessionId = endpoint.transport === "codex_app_server"
      ? (codexEndpointResumeThreadId(endpoint) ?? (endpoint.state !== "offline" ? endpoint.sessionId : undefined))
      : (isDirectLocalAgentTransport(endpoint.transport) && endpoint.state !== "offline"
          ? endpoint.sessionId
          : undefined);
    return { projectRoot, harness: endpoint.harness, ...(resumesSessionId ? { resumesSessionId } : {}) };
  },
  isEndpointAlive: (endpoint) => localEndpointCanReceive(endpoint, isLocalAgentEndpointAlive),
  supportsQueue: (endpoint) => endpoint.nodeId === nodeId && localEndpointSupportsQueue(
    endpoint, candidate => localInvocationService.supportsQueuedEndpoint(candidate),
  ),
  describeRemoteAuthorityIssue: (agent, authorityNode) =>
    meshForwardingService.describeRemoteAuthorityIssue(agent, authorityNode),
});

// Spine is the one ledger. The receipt files older builds wrote are only read,
// until storage maintenance sweeps the last of them.
const requestReceipts = new BrokerRequestReceipts(join(controlHome, "request-receipts"), {
  ledger: new SpineRequestLedger(spineBridge.kernel.writer),
});
const taskService = new BrokerTaskService({
  nodeId, operatorActorId, snapshot: () => runtime.peek(),
  durableMessage: id => journal.getMessage(id),
  openOperatorTasks: () => journal.openOperatorTasks(),
  invocation: id => knownInvocations.get(id),
  flight: id => journal.getFlight(id), currentFlight: id => journal.getCurrentFlightForInvocation(id),
  postMessage: postConversationMessage, recordFlight: persistFlight,
  onDefaultApplied: (invocation, flight, defaultAction) => recordDeputyDecision(() => {
    const workId = invocationWorkId(invocation);
    const deadline = invocation.metadata?.operatorAnswerDeadline;
    return deputyLedgerEntryForDefaultAction({
      invocationId: invocation.id, flightId: flight.id, defaultAction, actorId: invocation.requesterId,
      ...(workId ? { workId } : {}), ...(typeof deadline === "number" ? { deadline } : {}),
    });
  }),
  withTaskImage: (message, image, commit) => {
    if (!attachmentService) throw new Error("task images unavailable");
    return attachmentService.withTaskImage(message, image, commit);
  },
  accept: payload => deliveryAcceptanceService.accept(payload, { receiptReserved: true, admissionReserved: true }),
  interrupt: interruptFlightSession,
  steer: async (_invocation, flight, prompt, requester) => {
    const result = await steerBrokerFlight(flight.id, {
      prompt,
      taskFollowup: true,
      ...(requester ? { requester } : {}),
      allowRemoteForward: true,
    });
    return {
      ok: result.ok,
      steered: result.steered,
      method: result.method,
      transport: result.transport,
      ...(result.ok ? {} : { reason: result.reason ?? result.code }),
      detail: result.detail,
    };
  },
  cancelSupersededFlight: (flight, summary) => cancelSupersededFlight(flight.id, summary),
  forward: async (home, kind, payload) => {
    const node = runtime.peek().nodes[home];
    if (!node?.capabilities?.includes(SCOUT_TASKS_CAPABILITY) || !node.brokerUrl) throw new Error(`task home ${home} requires ${SCOUT_TASKS_CAPABILITY} and a reachable broker`);
    const wirePayload = kind === "ask" ? { ...(payload as ScoutDeliverRequest), intent: "task_ask" } : payload;
    const response = await daemonMeshPeerFetch(node.brokerUrl, `/v1/mesh/tasks/${kind}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(wirePayload), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      // Only a proven refusal from the task home settles the sender's receipt.
      if (kind === "ask" && response.status === 409) {
        const refusal = await response.clone().json().catch(() => null);
        if ((refusal?.error === "task_followup_not_sent" || refusal?.error === "task_followup_unauthorized") && typeof refusal.detail === "string" && typeof refusal.evidence === "string") {
          throw new ProvenRequestFailure(refusal.detail, refusal.error, refusal.evidence);
        }
      }
      throw new Error(`task home rejected request (${response.status}): ${describePeerErrorBody(await readPeerErrorText(response)) ?? "no reason given"}`);
    }
    return response.json();
  },
});
decisionCardService = new BrokerDecisionCardService({
  operatorActorId,
  record: id => { const record = runtime.collaborationRecord(id); return record?.kind === "question" ? record : undefined; },
  questionRecords: () => Object.values(runtime.peek().collaborationRecords).filter((record): record is QuestionRecord => record.kind === "question"),
  writeRecord: recordCollaborationDurably,
  message: id => readMessageRecord(runtime.peek().messages, id),
  invocation: id => knownInvocations.get(id),
  currentFlight: id => journal.getCurrentFlightForInvocation(id),
  where: ({ actorId, sessionId }) => decisionCardWhere(actorId, sessionId),
  reply: (input, extra) => taskService.reply(input, extra),
  decidePermission: (id, version, decision) => permissionService.decide(id, version, decision),
  log: (message, detail) => console.warn(message, detail),
});

/** Where a session runs, as a card names it: alias or name, harness, project. Never a raw id. */
function decisionCardWhere(actorId: string | undefined, sessionId: string | undefined): { session?: string; harness?: string; project?: string } {
  const snapshot = runtime.peek();
  const endpoint = Object.values(snapshot.endpoints).find(item => (sessionId && item.sessionId === sessionId) || (actorId && item.agentId === actorId));
  const agentId = endpoint?.agentId ?? actorId;
  const alias = agentId ? sessionActorAlias(snapshot, agentId) : null;
  const name = agentId && !alias ? brokerActorDisplayName(snapshot, agentId) : null;
  const looksRaw = (value: string | null) => !value || value === agentId || value === sessionId || /[:/]|[0-9a-f]{12,}/iu.test(value);
  const session = alias ?? (looksRaw(name) ? undefined : name!);
  const root = endpoint?.projectRoot ?? endpoint?.cwd;
  return {
    ...(session ? { session } : {}),
    ...(endpoint?.harness ? { harness: endpoint.harness } : {}),
    ...(root ? { project: basename(root) } : {}),
  };
}

const workRetry = new BrokerWorkRetryService({
  durableMessage: id => journal.getMessage(id),
  nodeId, snapshot: () => runtime.peek(), record: id => journal.getCollaborationRecord(id), durableStore,
  apply: record => runtime.upsertCollaboration(record), appendEvent: event => runtime.appendCollaborationEvent(event),
  accept: request => deliveryAcceptanceService.accept(request),
  place: (before, after, context) => placeRuntimeChange(workLifecycleRegistry.forRecord(before), before, after, context),
});

const taskReadyService = new BrokerTaskReadyService({
  nodeId, operatorActorId,
  resolve: ref => taskService.resolve(ref),
  flight: id => journal.getFlight(id) ?? runtime.peek().flights[id],
  recordFlight: flight => persistFlight(flight),
  workItem: (invocation) => {
    const workId = workItemStore.workIdForInvocation(invocation);
    const record = workId ? runtime.collaborationRecord(workId) : undefined;
    return record?.kind === "work_item" ? record : undefined;
  },
  recordWorkItem: async (record) => { await recordCollaborationDurably(record); },
  appendWorkEvent: async (event) => { await appendCollaborationEventDurably(event); },
  settleWorkItem: ({ invocation, flight }, input) => workItemStore.settleDoneWorkItem(flight, invocation, input),
  deliverContinue: async ({ invocation }, input) => {
    const response = await taskService.continueReady({ invocationId: invocation.id, requestId: input.requestId,
      actorId: input.actorId, notify: input.notify, workId: workItemStore.workIdForInvocation(invocation) });
    const flight = "flight" in response ? response.flight : undefined;
    const message = "message" in response ? response.message : undefined;
    return { ...(flight ? { invocationId: flight.invocationId, flightId: flight.id } : {}), ...(message ? { messageId: message.id } : {}) };
  },
  createId: createRuntimeId,
});

const operatorTaskExpiryTimer = setInterval(() => {
  void taskService.expireOperatorTasks()
    .then(() => decisionCardService?.settleDefaulted())
    .catch(error => console.warn("operator task expiry failed", error));
}, 1_000);
operatorTaskExpiryTimer.unref();

const forwardOwnerRequest: NonNullable<BrokerHttpRouterDeps["forwardRouteAliasRequest"]> = async ({ nodeSelector, path, method, body }) => {
  const matches = Object.values(runtime.peek().nodes).filter((candidate) =>
    candidate.id === nodeSelector || candidate.name === nodeSelector || candidate.hostName === nodeSelector
  );
  if (matches.length !== 1) {
    return {
      status: 400,
      body: {
        error: "ambiguous_alias_scope",
        detail: `host ${nodeSelector} is ${matches.length ? "ambiguous" : "unknown"}; use an exact node id`,
        candidates: matches.map((candidate) => candidate.id),
      },
    };
  }
  const authority = matches[0]!;
  if (authority.id === nodeId) return null;
  if (authority.meshId !== meshId) {
    return { status: 403, body: { error: "not_authorized", detail: "alias authority is outside the local owner realm" } };
  }
  if (!authority.brokerUrl) {
    return { status: 503, body: { error: "alias_target_unavailable", detail: `authoritative broker ${authority.id} is not reachable` } };
  }
  try {
    // Signed via the mesh peer client. Alias resolution is served to peers
    // at the remote tier (/v1/mesh/aliases/resolve, §4); other forwarded
    // paths (alias mutations, /v1/deliver) stay local-tier by design and
    // are unreachable to remote peers in enforce mode. Pre-trust-cone
    // peers lack the mesh route — fall back to the original path on 404.
    const peerPath = path === "/v1/aliases/resolve" ? "/v1/mesh/aliases/resolve" : path;
    const requestInit = {
      method,
      headers: {
        "content-type": "application/json",
        "x-openscout-mesh-id": meshId,
        "x-openscout-forwarded-node-id": nodeId,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    };
    let forwarded = await daemonMeshPeerFetch(authority.brokerUrl, peerPath, requestInit);
    if (forwarded.status === 404 && peerPath !== path) {
      forwarded = await daemonMeshPeerFetch(authority.brokerUrl, path, requestInit);
    }
    return {
      status: forwarded.status,
      body: await forwarded.json().catch(() => ({
        error: "alias_target_unavailable",
        detail: `authoritative broker ${authority.id} returned a non-JSON response`,
      })),
    };
  } catch (error) {
    return {
      status: 503,
      body: {
        error: "alias_target_unavailable",
        detail: `failed to forward alias request to ${authority.id}: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
};

// Archiving an agent thread and accepting a message in it run one at a time.
const agentThreadLock = createThreadLocks();

const deliveryAcceptanceService: BrokerDeliveryAcceptanceService = new BrokerDeliveryAcceptanceService({
  agentThreads: {
    operatorActorId,
    // The operator and the people they authorize (person actors, whose
    // sends the runtime has verified); never an agent.
    mayOpenThreads: (requesterId) =>
      requesterId === operatorActorId || brokerPersonActorIds(runtime.peek()).has(requesterId),
    nodeId,
    conversations: () => runtime.peek().conversations,
    endpoints: () => runtime.peek().endpoints,
    agent: (agentId) => runtime.peek().agents[agentId],
    findDirectConversation: (requesterId, agentId) => findDirectConversation(runtime.peek(), requesterId, agentId),
    readAgentThreading: readLocalAgentThreading,
    ensureDirectConversation: (requesterId, agentId) => ensureBrokerDeliveryConversation({ requesterId, targetAgentId: agentId }),
    upsertConversation: upsertConversationDurably,
    mintConversationId: (seed) => mintChannelId(seed
      ? () => createHash("sha256").update(seed).digest("hex").slice(0, 32)
      : randomUUID),
    now: () => Date.now(),
    withThreadLock: agentThreadLock,
    reopenThread: async (threadId) => {
      await durableRecords.setThreadArchived(threadId, false, { localNodeId: nodeId });
    },
  },
  workPageAvailable: () => projection.statusSnapshot().state === "ready",
  resolveTaskSkill: async (name, host) => (await targetSkills(homedir(), { name, host }, forwardOwnerRequest))[0]!,
  taskAsk: payload => taskService.ask(payload),
  recoverTaskFollowup: (actor, requestId) => taskService.recoverFollowup(actor, requestId),
  withTaskImage: (message, image, commit) => {
    if (!attachmentService) throw new Error("task images unavailable");
    return attachmentService.withTaskImage(message, image, commit);
  },
  withTaskImages: (message, uploads, commit) => {
    if (!attachmentService) throw new Error("task images unavailable");
    return attachmentService.withTaskImages(message, uploads, commit);
  },
  checkTaskPeer: payload => {
    if (!payload.task) return;
    const snapshot = runtime.peek();
    const target = payload.target;
    const host = target?.kind === "project_path" ? target.host : target?.kind === "session_id" ? target.host : undefined;
    if (isCloudHost(host)) return;
    const actorId = target?.kind === "agent_id" ? target.agentId : target?.kind === "agent_label"
      ? Object.values(agentDirectory(snapshot.agents)).find(agent => [agent.id, agent.handle, agent.displayName].includes(target.label))?.id : undefined;
    const endpoint = actorId ? homeEndpointForAgent(snapshot, actorId) : undefined;
    // Check the node routing will pick, not every record that shares the name.
    const peers = host ? meshHostDispatchPeers(resolveMeshHost({
      host,
      localNode: snapshot.nodes[nodeId],
      nodes: Object.values(snapshot.nodes).filter((node) => node.meshId === meshId),
      trustedNodeIds: new Set(trustedPeerStore?.listTrustedPeers().flatMap((peer) => peer.nodeId ? [peer.nodeId] : []) ?? []),
      isReachable: isReachableMeshNode,
    }))
      : endpoint ? [snapshot.nodes[endpoint.nodeId]].filter((node): node is NodeDefinition => Boolean(node)) : [];
    for (const peer of peers) if (peer.id !== nodeId && !peer.capabilities?.includes(SCOUT_TASKS_CAPABILITY))
      throw new Error(`target runtime does not advertise ${SCOUT_TASKS_CAPABILITY}; upgrade it before dispatch`);
  },
  submitSessionInput: input => deliverSessionInputViaV2(input, {
    nodeId,
    pipeline: v2Runtime?.pipeline,
    fallbackSubmit: next => deliverInPlace({ ...next, requireExactHarness: true }),
  }),
  upsertSessionInputActor: upsertActorDurably,
  commandAdmission,
  readAcceptedMessage: id => runtime.readMessage(id),
  readAcceptedInvocation: async id => knownInvocations.get(id),
  nodeId,
  operatorActorId,
  requestReceipts,
  runtimeSnapshot: () => runtime.peek(),
  readRuntimeCatalog: readBrokerRuntimeCatalogSnapshot,
  createId: createRuntimeId,
  syncRegisteredLocalAgentsIfChanged,
  metadataStringValue,
  messageRefCandidateForRouteTarget,
  resolveBrokerMessageRef: async (snapshot, ref) => durableStore.getMessage(ref) ?? resolveBrokerMessageRefAsync(snapshot, ref),
  ensureBrokerActorForDelivery,
  ensureBrokerDeliveryConversation,
  brokerRouteKind,
  messageVisibilityForConversation,
  brokerActorDisplayName,
  brokerTargetLabel,
  homeEndpointForAgent,
  titleCaseName,
  buildBrokerReturnAddressForActor,
  isOperatorDeliveryTarget,
  isLocalScoutProductTarget,
  onlineConversationNotifyTargets,
  resolveBrokerDeliveryTargetWithImplicitProjectAgent,
  createCardlessProjectSession: createProjectSessionForDelivery,
  recordScoutDispatch: recordScoutDispatchDurably,
  describeUnavailableDeliveryTarget: (snapshot, agent, targetSessionId) =>
    unavailableTargetService.describe(snapshot, agent, targetSessionId),
  buildUnavailableDispatchEnvelope: (askedLabel, unavailable) =>
    unavailableTargetService.buildEnvelope(askedLabel, unavailable),
  recordDeliveryWorkItemIfNeeded,
  prepareDeliveryWorkItemIfNeeded: workItemStore.prepareDeliveryWorkItemIfNeeded,
  deliveryWorkItemResolutionForTell,
  postConversationMessage,
  acceptInvocation: acceptInvocationDurably,
  dispatchAcceptedInvocation,
  queueOperatorDeliveryIssue: (input) => operatorAttentionService.queueDeliveryIssue(input),
  recordOperatorNeed: recordOperatorQuestion,
  queueOperatorSignal: (input) => operatorAttentionService.queueOperatorSignal(input),
  warn: (message, detail) => console.warn(message, detail),
});

const startupTrafficGate = new BrokerStartupTrafficGate(true);

const homeService = new BrokerHomeService({
  runtimeSnapshot: () => runtime.peek(),
  listActivityItems: (options) => projection.listActivityItems(options),
  projectionStatus: () => projection.statusSnapshot(),
  actorDisplayName: brokerActorDisplayName,
  operatorActorId,
});

// Spine status reads the log head from SQLite; one health response asks for it
// twice and probes can arrive in bursts, so a read serves for one second.
let spineStatusForHealth: { at: number; value: ReturnType<typeof spineBridge.status> } | null = null;
function readSpineStatusForHealth(): ReturnType<typeof spineBridge.status> {
  const now = Date.now();
  if (!spineStatusForHealth || now - spineStatusForHealth.at >= 1_000) {
    spineStatusForHealth = { at: now, value: spineBridge.status() };
  }
  return spineStatusForHealth.value;
}

const brokerService = createBrokerCoreService({
  baseUrl: brokerUrl,
  nodeId,
  meshId,
  localNode,
  runtime,
  projection,
  journal,
  threadEvents,
  readMessage: readDurableMessage,
  readMessages: (query) => journal.listMessages(query, runtime.peek().conversations),
  // `/health` must not wait on COUNT(*) over a large spine.sqlite: it reads the
  // last counts and the store refreshes them on a later timer turn.
  readDurableCounts: () => journal.peekDurableCounts(),
  getRegistryCounts: () => journal.getRegistryCounts(),
  readCursorsFor: ids => journal.readCursorsFor(ids),
  isReconciledStaleFlightActivityItem,
  readChildServices: () => ({
    ...webControl.readChildServiceSnapshots(),
  }),
  readProjectionStatus: () => projection.statusSnapshot(),
  readMemoryStatus: () => ({ storage: storageMonitor.status(), stateBudget: stateStorageBudget.status(), admission: commandAdmission.status(), requestReceipts: requestReceipts.status(), storageMaintenance: storageMaintenance.status(), storageRetention: storageRetention.status(), spine: readSpineStatusForHealth() }),
  readStartupStatus: () => startupTrafficGate.snapshot(),
  readStorageStatus: () => {
    const spine = readSpineStatusForHealth();
    return {
      // Spine is the canonical journal: this says whether its commits land.
      journal: spineBridge.kernel.writer.writeStatus(),
      spine,
      legacyMigration: {
        status: spine.migration.status,
        error: spine.migration.error,
        attempted: spine.migration.attempted,
        migrated: spine.migration.migrated,
        renamedTo: spine.migration.renamedTo,
      },
    };
  },
  budget: query => projection.budget(query),
  readHome: () => homeService.read(),
  readConversation: readDurableConversation,
  // Observe-tier twin of the home feed: bounded, scoped to agents homed here,
  // and readable by a signed peer where /v1/home never is (mesh trust cone §4).
  readMeshNodeState: async (query) => {
    const report = readMeshNodeState({
      snapshot: () => runtime.peek(),
      nodeId,
      meshId,
      build: loadScoutNodeBuild(),
      actorDisplayName: brokerActorDisplayName,
      sessionNamer: sessionNameService ? () => sessionNameService.endpointNamer() : undefined,
    }, query);
    // A read scoped to one repo or agent asks about that, not about the host.
    if (query?.projectRoot || query?.agentId) return report;
    return { ...report, machine: await hostMachine.read() };
  },
  readCapabilities: readBrokerCapabilityMatrixSnapshot,
  readRuntimeCatalog: readBrokerRuntimeCatalogSnapshot,
  executeCommand: handleCommand,
  postConversationMessage,
  upsertMessageReaction: async (input) => {
    const result = durableStore.upsertMessageReaction(input);
    if (!result.replayed) controlStreams.reactionCommitted(input.channelId);
    return result;
  },
  removeMessageReaction: async (input) => {
    const result = durableStore.removeMessageReaction(input);
    if (!result.replayed) controlStreams.reactionCommitted(input.channelId);
    return result;
  },
  listMessageReactions: async (channelId) => durableStore.listMessageReactions(channelId),
  deliver: (payload, options) => deliveryAcceptanceService.accept(payload, options),
  invokeAgent: handleInvocationRequest,
});

const brokerRepoTailService = new BrokerRepoTailService({
  readBrokerSnapshot: async () => runtime.peek(),
  getRepoWatchSnapshot,
  repoWatchHintsFromBrokerSnapshot: ({ agents, endpoints }) => repoWatchHintsFromBrokerSnapshot({
    agents: agentDirectory(agents),
    endpoints: endpointDirectory(endpoints),
  }),
  repoWatchHintsFromTailDiscovery,
  getTailDiscovery,
  readRecentLiveEvents,
  readRecentTranscriptEvents,
  repoWatchServeCacheTtlMs,
  repoWatchRehydrateAfterMs,
  tailRecentServeCacheTtlMs,
  warn: (message) => console.warn(message),
});

const rendezvousService = new BrokerRendezvousService();

// Machine inventory (docs/eng/sco-104-machines.md). Shares the control-plane
// store with trusted peers; when that store is absent the service reports
// itself unavailable and its routes answer 503 rather than an empty roster.
const machineService = new BrokerMachineService({
  store: sharedControlPlaneStore,
  nodes: () => ({ ...runtime.peek().nodes }),
  localNodeId: nodeId,
  localHostName: hostname(),
  directDiscoveryEnabled: () => directNetworkingEnabled(),
});

const meshApprovalsConfigFile = meshApprovalsConfigPath(supportDirectory);
const readMeshApprovals = () => readMeshApprovalsConfig(meshApprovalsConfigFile);
const meshApprovalShare = createMeshApprovalShare({
  nodeId,
  listSnapshots: () => listPairingSessionSnapshots(),
  decide: (input) => decidePairingApproval(input),
  listNativePermissions: () => permissionService.listPending(),
  decideNativePermission: async (input) => {
    const peerKeyId = input.actor.startsWith("peer:") ? input.actor.slice("peer:".length) : undefined;
    await permissionService.decide(
      input.requestId,
      input.version,
      input.decision,
      undefined,
      peerKeyId
        ? { actorId: peerKeyId, rootActorId: operatorActorId, source: "unverified", peerKeyId, rootPeerKeyId: peerKeyId }
        : { actorId: operatorActorId, rootActorId: operatorActorId, source: "local-admin" },
      "mac-companion",
    );
  },
  readConfig: readMeshApprovals,
  auditPath: join(supportDirectory, "logs", "mesh-approvals.log"),
});
const meshApprovalWatch = createMeshApprovalWatch({
  peerFetch: daemonMeshPeerFetch,
  readConfig: readMeshApprovals,
  listPeers: () => (trustedPeerStore?.listTrustedPeers() ?? []).flatMap((peer) => {
    if (peer.revokedAt || !peer.nodeId || peer.nodeId === nodeId) return [];
    if (peer.expiresAt && peer.expiresAt <= Date.now()) return [];
    const node = runtime.node(peer.nodeId);
    return [{ keyId: peer.keyId, nodeId: peer.nodeId, label: node?.name || peer.label, brokerUrl: node?.brokerUrl }];
  }),
});

// Fleet replication (step 1): one change stream per trusted peer, mirrored
// read-only into this node's Spine. Peers serve the stream at control tier.
// OPENSCOUT_MESH_PEER_LINKS=0 turns the reading side off; this node's own
// stream is served either way.
const spinePeerMirror = new SpinePeerMirror(spineBridge.kernel.writer);
function activeTrustedPeerNodeIds(): Set<string> {
  const active = new Set<string>();
  const nowMs = Date.now();
  for (const peer of trustedPeerStore?.listTrustedPeers() ?? []) {
    if (peer.revokedAt || !peer.nodeId || peer.nodeId === nodeId) continue;
    if (peer.expiresAt && peer.expiresAt <= nowMs) continue;
    active.add(peer.nodeId);
  }
  return active;
}
function purgeRevokedPeerMirrors(): void {
  spinePeerMirror.purgeRevokedPeers(activeTrustedPeerNodeIds());
}
const meshPeerLinks = process.env.OPENSCOUT_MESH_PEER_LINKS === "0" ? null : createMeshPeerLinks({
  peerFetch: daemonMeshPeerFetch,
  mirror: spinePeerMirror,
  // Newest grant first: when a node has more than one active key, its link
  // uses the latest enrollment.
  listPeers: () => [...(trustedPeerStore?.listTrustedPeers() ?? [])].sort((a, b) => b.grantedAt - a.grantedAt).flatMap((peer) => {
    if (peer.revokedAt || !peer.nodeId || peer.nodeId === nodeId) return [];
    if (peer.expiresAt && peer.expiresAt <= Date.now()) return [];
    const node = runtime.node(peer.nodeId);
    return [{ keyId: peer.keyId, nodeId: peer.nodeId, label: node?.name || peer.label, brokerUrl: node?.brokerUrl }];
  }),
  log: (message) => console.log(`[openscout-runtime] ${message}`),
});
if (!meshPeerLinks) {
  purgeRevokedPeerMirrors();
}

async function forwardAttachmentHostRead(input: import("./host-web-request.js").HostWebRequest & { nodeId: string }): Promise<import("./host-web-request.js").HostWebResponse> {
  const authority = runtime.node(input.nodeId);
  if (!authority || authority.meshId !== meshId) {
    return { status: 404, body: { error: "Destination is not in this mesh" } };
  }
  if (authority.id === nodeId) return input.path === "/v1/attachments/read"
    ? { status: 503, body: { error: "attachments_unavailable" } }
    : webControl.requestForHost(input);
  const authorityUrls = httpMeshUrlsForNode(authority);
  if (authorityUrls.length === 0) return { status: 503, body: { error: "Destination broker is unavailable" } };
  if (input.path === "/v1/attachments/read") {
    if (!authorityUrls.some((candidateUrl) => brokerUrlTrustedOnlyFor(input.nodeId, candidateUrl))) {
      return { status: 503, body: { error: "attachments_unavailable" } };
    }
  }
  for (const candidateUrl of authorityUrls) {
    if (input.path === "/v1/attachments/read" && !brokerUrlTrustedOnlyFor(input.nodeId, candidateUrl)) {
      continue;
    }
    try {
      const forwarded = await daemonMeshPeerFetch(candidateUrl, "/v1/mesh/web-request", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: input.path, method: input.method, body: input.body }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!forwarded.ok) return { status: forwarded.status, body: { error: input.path === "/v1/attachments/read" ? "attachments_unavailable" : "Destination broker rejected host routing; check its version and mesh trust" } };
      if (input.path === "/v1/attachments/read") return await readAttachmentHostResponse(forwarded, input.body as import("@openscout/protocol").ReadAttachment);
      const result = await forwarded.json() as { status: number; body: unknown };
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599) {
        return { status: 502, body: { error: "Destination broker returned an invalid host response" } };
      }
      return result;
    } catch (error) {
      if (isMeshPeerTrustError(error)) {
        return { status: 502, body: { error: "Destination broker could not be reached" } };
      }
    }
  }
  return { status: 502, body: { error: "Destination broker could not be reached" } };
}

const showStore = new BrokerShowStore(join(supportDirectory, "shows"), nodeId);
/** The operator's name for the session wins; else the agent's display name. */
function createPostAuthorNamer(): PostAuthorNamer {
  const resolve = sessionNameService?.resolver();
  const endpointNamer = resolve ? sessionNameService!.endpointNamer(resolve) : undefined;
  const snapshot = runtime.peek();
  return ({ agentId, harness, sessionId, endpoint }) => {
    if (resolve && endpointNamer) {
      if (harness && sessionId) {
        const resolved = resolve(harness, sessionId, null);
        if (resolved.source === "operator" && resolved.name) return resolved.name;
      }
      const named = endpoint ? endpointNamer(endpoint) : null;
      if (named) return named;
    }
    const display = brokerActorDisplayName(snapshot, agentId);
    return display && display !== agentId ? display : undefined;
  };
}
const postAuthorName: PostAuthorNamer = (input) => createPostAuthorNamer()(input);

// The feed's read of work items, joining aux work items (`control-plane.sqlite`)
// with core entities (`spine.sqlite`) on a dedicated read-only connection so a
// long read never holds the projection's writer.
let feedWorkDb: ControlPlaneSqliteDatabase | null = null;
function readFeedWork(read: Parameters<typeof queryFeedWorkFromSpine>[2]) {
  if (!feedWorkDb) {
    feedWorkDb = openControlPlaneSqliteDatabase(dbPath, { readonly: true, create: false });
    feedWorkDb.exec("PRAGMA busy_timeout = 2500;");
  }
  return queryFeedWorkFromSpine(feedWorkDb, spineBridge.kernel.reader, read, configuredOperatorActorIds());
}

const postStore = new BrokerPostStore(join(supportDirectory, "posts"), nodeId);
const deskStore = new BrokerDeskStore(supportDirectory);
const notifyDeskChanged = (change?: { kind?: string; source?: string; key?: string }) => {
  emitMobileSignal({
    signal: "desk.updated",
    ...(change?.source ? { agentId: change.source } : {}),
    ...(change?.key ? { requestId: change.key } : {}),
    ...(change?.kind ? { label: change.kind } : {}),
  });
};
const workspaceSuggestionStore = new WorkspaceSuggestionStore(workspaceSuggestionsDbPath(supportDirectory));
const workspaceSuggestionService = new WorkspaceSuggestionService({
  store: workspaceSuggestionStore,
  configPath: workspaceWatchConfigPath(supportDirectory),
  resolveEngine: (config) => {
    if (config.engine === "vercel-gateway-zdr") {
      const apiKey = process.env.VERCEL_AI_GATEWAY_API_KEY?.trim();
      if (!apiKey) return null;
      return createVercelGatewayZdrEngine({
        apiKey,
        ...(process.env.OPENSCOUT_SUGGEST_MODEL?.trim() ? { model: process.env.OPENSCOUT_SUGGEST_MODEL.trim() } : {}),
        ...(process.env.OPENSCOUT_VERCEL_GATEWAY_URL?.trim() ? { endpoint: process.env.OPENSCOUT_VERCEL_GATEWAY_URL.trim() } : {}),
      });
    }
    if (config.engine === "cf-workers-ai") {
      const endpoint = process.env.OPENSCOUT_SUGGEST_WORKER_URL?.trim();
      if (!endpoint) return null;
      return createCloudflareWorkersAiEngine({
        endpoint,
        ...(process.env.OPENSCOUT_SUGGEST_WORKER_TOKEN?.trim() ? { apiToken: process.env.OPENSCOUT_SUGGEST_WORKER_TOKEN.trim() } : {}),
        ...(process.env.OPENSCOUT_SUGGEST_MODEL?.trim() ? { model: process.env.OPENSCOUT_SUGGEST_MODEL.trim() } : {}),
      });
    }
    return null;
  },
  onSuggestionCreated: (record) => {
    deskStore.upsertLooseEnd({
      key: `workspace:${record.id}`,
      source: record.provenance.source,
      title: record.suggestion.title,
      subtitle: `${record.provenance.fromDisplay}${record.provenance.replyToMismatch ? " (Reply-To mismatch)" : ""} · ${record.suggestion.kind}`,
      project: record.suggestion.agentCategory ?? undefined,
      at: record.createdAt,
      url: record.provenance.openOriginalUrl,
    });
    notifyDeskChanged({ kind: "looseEnd", source: record.provenance.source, key: `workspace:${record.id}` });
  },
});
// Routines post as their owner, under the routine's title.
const routineRunner = new RoutineRunner({
  nodeId,
  getWorkItem: id => journal.getCollaborationRecord(id),
  applyWorkItem: record => runtime.upsertCollaboration(record),
  listActions: () => journal.listDurableActions(),
  getAction: actionId => journal.getDurableAction(actionId),
  runDurableWrite,
  commitEntries: commitDurableEntries,
  post: ({ routine, text, links }) => {
    const metadata = (routine.metadata ?? {}) as DurableCheckbackMetadata;
    return postStore.post({
      text, links,
      currentDirectory: typeof metadata.currentDirectory === "string" ? metadata.currentDirectory : homedir(),
      author: { agentId: typeof metadata.ownerId === "string" ? metadata.ownerId : operatorActorId, name: String(metadata.title ?? "Routine") },
    });
  },
  desk: {
    callout: async ({ routine, payload }) => {
      const metadata = (routine.metadata ?? {}) as DurableCheckbackMetadata;
      const source = typeof payload.source === "string" && payload.source.trim()
        ? payload.source.trim()
        : String(metadata.title ?? routine.id);
      if (payload.clear === true) {
        const result = deskStore.clearCallout({
          id: typeof payload.id === "string" ? payload.id : undefined,
          source,
        });
        if (result.removed > 0) notifyDeskChanged({ kind: "callout", source });
        return { ok: true, cleared: true, removed: result.removed };
      }
      const callout = deskStore.publishCallout({
        id: typeof payload.id === "string" ? payload.id : undefined,
        source,
        text: typeof payload.text === "string" ? payload.text : "",
        tone: typeof payload.tone === "string" ? payload.tone as "warm" | "atc" | "info" | "alert" : undefined,
        ttlMs: typeof payload.ttlMs === "number" ? payload.ttlMs : undefined,
        speak: payload.speak === true,
        action: payload.action && typeof payload.action === "object"
          ? payload.action as { label: string; sessionId?: string; url?: string; expandZone?: "decisions" | "search" }
          : undefined,
      });
      notifyDeskChanged({ kind: "callout", source: callout.source, key: callout.id });
      return { ok: true, callout };
    },
    looseEnd: async ({ routine, payload }) => {
      const metadata = (routine.metadata ?? {}) as DurableCheckbackMetadata;
      const source = typeof payload.source === "string" && payload.source.trim()
        ? payload.source.trim()
        : String(metadata.title ?? routine.id);
      const result = deskStore.upsertLooseEnd({
        key: typeof payload.key === "string" ? payload.key : "",
        source,
        title: typeof payload.title === "string" ? payload.title : undefined,
        subtitle: typeof payload.subtitle === "string" ? payload.subtitle : undefined,
        project: typeof payload.project === "string" ? payload.project : undefined,
        at: typeof payload.at === "number" ? payload.at : undefined,
        url: typeof payload.url === "string" ? payload.url : undefined,
        sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
        cleared: payload.cleared === true || payload.clear === true,
      });
      notifyDeskChanged({ kind: "looseEnd", source, key: typeof payload.key === "string" ? payload.key : undefined });
      return { ok: true, ...result };
    },
  },
  facts: () => {
    const snapshot = runtime.peek();
    const flights = Object.values(snapshot.flights ?? {});
    return {
      nodeId,
      agents: Object.keys(snapshot.agents ?? {}).length,
      runningFlights: flights.filter(flight => flight.state === "running" || flight.state === "waiting").length,
    };
  },
  log: line => console.log(line),
});

const trackerRunner = new TrackerRunner({
  applyWorkItem: record => runtime.upsertCollaboration(record),
  nodeId,
  getWorkItem: id => journal.getCollaborationRecord(id),
  listActions: () => journal.listDurableActions(),
  getAction: actionId => journal.getDurableAction(actionId),
  runDurableWrite,
  commitEntries: commitDurableEntries,
  post: ({ tracker, text, links }) => {
    const metadata = (tracker.metadata ?? {}) as DurableCheckbackMetadata;
    return postStore.post({
      text,
      links,
      currentDirectory: typeof metadata.currentDirectory === "string" ? metadata.currentDirectory : homedir(),
      author: {
        agentId: typeof metadata.ownerId === "string" ? metadata.ownerId : operatorActorId,
        name: String(metadata.title ?? "Tracker"),
      },
    });
  },
  desk: {
    callout: async ({ tracker, payload }) => {
      const metadata = (tracker.metadata ?? {}) as DurableCheckbackMetadata;
      const source = String(metadata.title ?? tracker.id);
      const callout = deskStore.publishCallout({
        source,
        text: typeof payload.text === "string" ? payload.text : "",
        tone: typeof payload.tone === "string" ? payload.tone as "warm" | "atc" | "info" | "alert" : undefined,
        action: payload.action && typeof payload.action === "object"
          ? payload.action as { label: string; sessionId?: string; url?: string; expandZone?: "decisions" | "search" }
          : undefined,
      });
      notifyDeskChanged({ kind: "callout", source: callout.source, key: callout.id });
      return { ok: true, callout };
    },
    looseEnd: async ({ tracker, payload }) => {
      const metadata = (tracker.metadata ?? {}) as DurableCheckbackMetadata;
      const source = String(metadata.title ?? tracker.id);
      const result = deskStore.upsertLooseEnd({
        key: typeof payload.key === "string" ? payload.key : `tracker:${tracker.id}`,
        source,
        title: typeof payload.title === "string" ? payload.title : undefined,
        subtitle: typeof payload.subtitle === "string" ? payload.subtitle : undefined,
        url: typeof payload.url === "string" ? payload.url : undefined,
      });
      notifyDeskChanged({ kind: "looseEnd", source, key: typeof payload.key === "string" ? payload.key : `tracker:${tracker.id}` });
      return { ok: true, ...result };
    },
  },
  isAgent: id => Boolean(runtime.agent(id)),
  wake: async ({ tracker, targetAgent, outcome, summary, url, postId, prompt, invocationId = `inv-${randomUUID()}` }) => {
    const metadata = (tracker.metadata ?? {}) as DurableCheckbackMetadata;
    // Accepted before a restart: its dispatch job already owns the run.
    if (journal.getInvocation(invocationId)) return { invocationId };
    const result = await handleInvocationRequest({
      id: invocationId,
      origin: { source: "verified" },
      requesterId: typeof metadata.ownerId === "string" ? metadata.ownerId : operatorActorId,
      requesterNodeId: nodeId,
      targetAgentId: targetAgent,
      action: "consult",
      task: prompt,
      ensureAwake: true,
      stream: false,
      context: {
        trackerId: tracker.id,
        trackerOutcome: outcome,
        trackerSummary: summary,
        ...(postId ? { postId } : {}),
        ...(url ? { url } : {}),
      },
      labels: ["tracker", outcome],
      createdAt: Date.now(),
    });
    return { invocationId: result.invocationId ?? invocationId };
  },
  log: line => console.log(line),
});

// Releasing a dead cardless session stamps its endpoint stopped before its
// worktree goes, so nothing relaunches into the folder after it is gone.
const worktreeServiceOptions: ConstructorParameters<typeof WorktreeInventoryService>[0] = {
  nodeId,
  snapshot: () => runtime.peek(),
  isEndpointAlive: isLocalAgentEndpointAliveAsync,
  ready: () => startupTrafficGate.snapshot().mutationsAdmitted,
  releaseEndpoints: async (endpoints, worktree) => {
    const retiredAt = Date.now();
    for (const endpoint of endpoints) {
      await persistEndpoint({
        ...endpoint,
        state: "stopped",
        metadata: {
          ...(endpoint.metadata ?? {}),
          staleLocalRegistration: true,
          retiredAt,
          worktreeRetiredAt: retiredAt,
          worktreeRetiredPath: worktree.path,
        },
      });
    }
  },
};
// Retires dispatched-agent worktrees once they are idle, clean and merged.
const worktreeRetirement = new WorktreeRetirementService({
  ...worktreeServiceOptions,
  settings: () => resolveWorktreeRetirementSettings(loadUserConfig(), resolveRuntimeLifecycleConfig().inactivityHours),
  intervalMs: Number.parseInt(process.env.OPENSCOUT_WORKTREE_RETIRE_INTERVAL_MS ?? "3600000", 10) || 3_600_000,
  log: (line) => console.log(line),
});
// Lists every linked worktree and removes the ones it is asked to. Unlike the
// sweep, it never picks a worktree itself.
const worktreeInventory = new WorktreeInventoryService({
  ...worktreeServiceOptions,
  knownPaths: async () => [
    ...repoWatchHintsFromBrokerSnapshot(runtime.peek()),
    ...repoWatchHintsFromTailDiscovery(await getTailDiscovery(false)),
  ].map((hint) => hint.path),
});

const fallbackRunService = new BrokerFallbackRunService({
  nodeId,
  systemActorId: systemActor.id,
  receiptDirectories: [
    join(controlHome, "state", "fallback-receipts"),
    // Callers without OPENSCOUT_CONTROL_HOME write here.
    join(supportDirectory, "fallback-receipts"),
  ],
  personActorIds: () => brokerPersonActorIds(runtime.peek()),
  invocation: (id) => knownInvocations.get(id),
  flightForInvocation: (id) => journal.getCurrentFlightForInvocation(id),
  upsertActor: upsertActorDurably,
  ensureActor: ensureBrokerActorForDelivery,
  ensureConversation: ensureBrokerDeliveryConversation,
  recordInvocation: recordInvocationDurably,
  log: (message) => console.warn(`[openscout-runtime] ${message}`),
});
const roomConveneService = new RoomConveneService({
  nodeId,
  operatorId: operatorActorId,
  stateFilePath: join(controlHome, "room-convenes.json"),
  resolveRouteOrigin: (explicitOrigin) => {
    if (explicitOrigin?.trim()) {
      return { origin: explicitOrigin.trim().replace(/\/+$/, ""), source: "explicit" };
    }
    const publicOrigin = process.env.OPENSCOUT_PUBLIC_ORIGIN?.trim()
      || process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim();
    if (publicOrigin) {
      return { origin: publicOrigin.replace(/\/+$/, ""), source: "public_origin" };
    }
    const webPort = webControl.port() ?? 43120;
    const tailnetHost = tailnetWebHosts[0]?.trim().replace(/\.$/, "");
    if (tailnetHost) {
      return { origin: `http://${tailnetHost}:${webPort}`, source: "mesh_origin" };
    }
    return { origin: `http://127.0.0.1:${webPort}`, source: "local_web" };
  },
  updateConversation: durableRecords.updateConversation,
  getConversation: (conversationId) => runtime.conversation(conversationId),
  channelInvites: channelInviteService,
  getFlight: (flightId) => journal.getFlight(flightId),
  flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
  inspectBoardConnection: vercelBoardService
    ? async (connectionId) => {
        const list = await vercelBoardService.status(connectionId);
        const first = list[0];
        if (!first) return null;
        return {
          connectionId: first.id,
          board: first.url,
          channels: first.channels,
        };
      }
    : undefined,
  boardRooms: vercelBoardService
    ? createVercelBoardRoomBridge(vercelBoardService)
    : undefined,
  summonParticipant: async (request) => {
    const spec = request.participant.spec;
    const target: import("@openscout/protocol").ScoutRouteTarget | undefined =
      request.participant.kind === "host" && spec.project
        ? { kind: "project_path", projectPath: spec.project, ...(spec.host ? { host: spec.host } : {}) }
        : request.participant.kind === "session" && spec.sessionId
          ? { kind: "session_id", sessionId: spec.sessionId, ...(spec.host ? { host: spec.host } : {}) }
          : spec.agentId
            ? { kind: "target_handle", handle: spec.agentId }
            : undefined;
    if (!target) {
      throw new Error(`Participant "${request.participant.label}" is missing a routable target (agentId, sessionId, or host + project).`);
    }
    const accepted = await deliveryAcceptanceService.accept({
      requestId: `convene-${request.conveneId}-${request.participant.id}`,
      requesterId: request.createdByActorId,
      requesterNodeId: nodeId,
      intent: "consult",
      body: request.prompt,
      target,
      ...(spec.agentId ? { targetAgentId: spec.agentId } : {}),
      ...(spec.sessionId ? { targetSessionId: spec.sessionId } : {}),
      ensureAwake: true,
      ...(spec.harness || spec.model
        ? { execution: { ...(spec.harness ? { harness: spec.harness as any } : {}), ...(spec.model ? { model: spec.model } : {}) } }
        : {}),
      labels: ["room-convene", `convene:${request.conveneId}`],
    });
    const delivered = accepted as {
      invocationId?: string;
      flightId?: string;
      targetAgentId?: string;
      invocation?: { id?: string; targetAgentId?: string };
      flight?: { id?: string };
    };
    return {
      invocationId: delivered.invocationId ?? delivered.invocation?.id,
      flightId: delivered.flightId ?? delivered.flight?.id,
      actorId: delivered.targetAgentId ?? delivered.invocation?.targetAgentId ?? spec.agentId,
    };
  },
  postRoomMessage: async ({ conversationId, actorId, body, replyToMessageId, messageClass, metadata }) => {
    const id = createRuntimeId("msg");
    const createdAt = Date.now();
    await postConversationMessage({
      id,
      conversationId,
      actorId,
      originNodeId: nodeId,
      class: messageClass ?? "status",
      body,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      visibility: "workspace",
      policy: "durable",
      createdAt,
      metadata,
    });
    return { messageId: id, createdAt };
  },
  readRoomMessages: async ({ conversationId, limit, since }) => {
    const messages = (await brokerService.readMessages?.({
      conversationId,
      limit,
      ...(since !== undefined ? { since } : {}),
    })) ?? [];
    const snapshot = runtime.peek();
    return messages.map((msg) => ({
      id: msg.id,
      actorId: msg.actorId,
      actorName: snapshot.actors[msg.actorId]?.displayName
        ?? snapshot.agents[msg.actorId]?.displayName
        ?? undefined,
      body: msg.body,
      createdAt: msg.createdAt,
      replyToMessageId: msg.replyToMessageId ?? null,
      class: msg.class,
    }));
  },
  escalateMissing: async ({ convene, target, summary }) => {
    if (target === "scoutbot") {
      const accepted = await deliveryAcceptanceService.accept({
        requestId: `convene-escalate-${convene.id}`,
        requesterId: convene.createdByActorId,
        requesterNodeId: nodeId,
        intent: "consult",
        target: { kind: "target_handle", handle: "scoutbot" },
        targetAgentId: "scoutbot",
        body: [
          summary,
          "",
          `Convene ID: ${convene.id}`,
          "Diagnose why the missing participant(s) did not join, retry if safe, or bring a concise decision back to the operator.",
        ].join("\n"),
        ensureAwake: true,
        labels: ["room-convene", "convene-escalation", `convene:${convene.id}`],
      });
      const delivered = accepted as { invocationId?: string; invocation?: { id?: string } };
      return { invocationId: delivered.invocationId ?? delivered.invocation?.id };
    }
    return undefined;
  },
  warn: (message, error) => console.warn(`[openscout-runtime] ${message}`, error ?? ""),
});

const ownedWorktreeRetirementTimers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleOwnedWorktreeRetirement(sessionId: string): void {
  if (shuttingDown || ownedWorktreeRetirementTimers.has(sessionId)
      || !runtime.endpointsForAgent(sessionId, { nodeId, includeOffline: true })
        .some((endpoint) => endpoint.metadata?.workspaceOwnership)) return;
  const attempt = (remaining: number): void => {
    const timer = setTimeout(() => {
      void worktreeRetirement.retireOwned(sessionId).then((retired) => {
        if (!shuttingDown && !retired && remaining > 0) attempt(remaining - 1);
        else ownedWorktreeRetirementTimers.delete(sessionId);
      }, (error) => {
        ownedWorktreeRetirementTimers.delete(sessionId);
        console.warn("[openscout-runtime] owned worktree retirement kept the workspace:", error);
      });
    }, remaining === 2 ? 1_000 : 30_000);
    timer.unref?.();
    ownedWorktreeRetirementTimers.set(sessionId, timer);
  };
  attempt(2);
}

let roleStageController: { startBackgroundLoop: (intervalMs?: number, workspaceId?: string) => void; close: () => void } | null = null;

const lifecycleHooks = new LifecycleHooks({
  settingsPath: resolveClaudeSettingsPath(),
  wrapperPath: join(resolveOpenScoutSupportPaths().runtimeDirectory, "hooks", LIFECYCLE_HOOK_WRAPPER),
  socketPath: brokerSocketPath,
});

const tcpBindHost = isLoopbackHost(host) || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
const defaultWorkloadIssuer = `http://${tcpBindHost.includes(":") ? `[${tcpBindHost}]` : tcpBindHost}:${port}`;
const workSweeps = routeAliasDatabase
  ? new BrokerWorkSweepService(
    new DesignSweepCoordinator({ database: routeAliasDatabase }),
    workLifecycles,
    (connectionId) => vercelBoardService?.pokeOutbox(connectionId),
  )
  : undefined;

function remoteFlightHomeNodeId(
  invocation: InvocationRequest | undefined,
  flight: FlightRecord,
): string | null {
  const snapshot = runtime.peek();
  return resolveRemoteFlightExecutionNodeId({
    localNodeId: nodeId,
    flight,
    invocation,
    traceNodeId: flightSessionTrace(flight).at(-1)?.nodeId,
    agents: snapshot.agents,
    endpoints: snapshot.endpoints,
  });
}

function resolveCurrentFlightForActuation(
  id: string,
  invocationId?: string,
): FlightRecord | undefined {
  const direct = journal.getFlight(id) ?? runtime.flight(id);
  const byInvocation = !direct
    ? (journal.getCurrentFlightForInvocation(invocationId ?? id)
      ?? runtime.flightForInvocation(invocationId ?? id))
    : undefined;
  const initial = direct ?? byInvocation;
  if (!initial) return undefined;
  let flight: FlightRecord = journal.getCurrentFlightForInvocation(initial.invocationId) ?? initial;
  const seen = new Set<string>([flight.id]);
  while (typeof flight.metadata?.supersededByFlightId === "string") {
    const nextId: string = flight.metadata.supersededByFlightId.trim();
    if (!nextId || seen.has(nextId)) break;
    seen.add(nextId);
    const next: FlightRecord | undefined = journal.getFlight(nextId) ?? runtime.flight(nextId);
    if (!next) break;
    flight = next;
  }
  return flight;
}

function classifyFlightSessionInterrupt(
  invocation: InvocationRequest,
  flight: FlightRecord,
): "not_needed" | "interrupt" | "unavailable" | "remote" {
  const remoteHome = remoteFlightHomeNodeId(invocation, flight);
  if (remoteHome) {
    const forwardedDelivery = journal.findDelivery(
      (delivery) => delivery.invocationId === invocation.id
        && delivery.transport === "peer_broker"
        && (delivery.status === "sent"
          || delivery.status === "peer_acked"
          || delivery.status === "acknowledged"
          || delivery.status === "running"),
      { invocationId: invocation.id },
    );
    if (flight.state === "queued" && !forwardedDelivery) {
      return "not_needed";
    }
    return "remote";
  }
  if (activeTurnTracker.hasActive({ flightId: flight.id, invocationId: invocation.id })) {
    return "interrupt";
  }
  const sessionId = flightSessionTrace(flight).at(-1)?.sessionId ?? invocation.execution?.targetSessionId;
  if (!sessionId || flight.state === "queued" || flight.state === "waking") return "not_needed";
  const endpoint = resolveLocalEndpointForFlight(invocation, flight);
  if (!endpoint) return "unavailable";
  return isInterruptibleLocalEndpoint(endpoint) ? "interrupt" : "not_needed";
}

async function forwardRemoteFlightCancel(
  invocation: InvocationRequest,
  flight: FlightRecord,
  reason: string,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const remoteHome = remoteFlightHomeNodeId(invocation, flight);
  if (!remoteHome) return false;
  const peerNode = runtime.peek().nodes[remoteHome];
  if (!peerNode?.brokerUrl) return false;
  try {
    const response = await daemonMeshPeerFetch(
      peerNode.brokerUrl,
      `/v1/mesh/flights/${encodeURIComponent(flight.id)}/cancel`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reason,
          invocationId: invocation.id,
          ...(options.force ? { force: true } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
        responseTimeoutMs: 15_000,
      },
    );
    if (response.ok) {
      const payload = await response.json().catch(() => null) as {
        ok?: unknown;
        state?: unknown;
        interrupted?: unknown;
        method?: unknown;
        transport?: unknown;
        detail?: unknown;
      } | null;
      if (payload?.ok === true && (payload.state === "cancelled" || payload.state === "completed" || payload.state === "failed")) {
        recordFlightInterruptReceipt(flight.id, {
          ok: true,
          acted: payload.interrupted === true,
          method: typeof payload.method === "string" ? (payload.method as TurnActuationResult["method"]) : null,
          transport: typeof payload.transport === "string" ? payload.transport : null,
          ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}),
        });
        return true;
      }
      return false;
    }
    // Older peer runtimes without POST /v1/mesh/flights/:id/cancel answer 404 or 403 local-only:
    // fall back to control-tier POST /v1/mesh/tasks/ask with cancel=true.
    if (response.status === 404 || response.status === 403) {
      const fallback = await daemonMeshPeerFetch(peerNode.brokerUrl, "/v1/mesh/tasks/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: `cancel-${flight.id}-${Date.now()}`,
          body: reason,
          intent: "task_ask",
          requesterId: invocation.requesterId,
          caller: { actorId: invocation.requesterId },
          task: { version: 1, ref: invocation.id, cancel: true },
        }),
        signal: AbortSignal.timeout(15_000),
        responseTimeoutMs: 15_000,
      });
      return fallback.ok;
    }
    return false;
  } catch {
    return false;
  }
}

const cancelWorkPlanFlight = createDaemonWorkFlightCanceller({
  getFlight: (flightId) => journal.getFlight(flightId),
  getCurrentFlightForInvocation: (invocationId) => journal.getCurrentFlightForInvocation(invocationId),
  getInvocation: (invocationId) => knownInvocations.get(invocationId),
  persistFlight,
  interruptFlightSession,
  cancelRemoteFlight: forwardRemoteFlightCancel,
  classifySessionInterrupt: classifyFlightSessionInterrupt,
});

async function cancelBrokerFlight(
  id: string,
  options: { reason?: string; force?: boolean; invocationId?: string; attribution?: ScoutAttribution; allowRemoteForward: boolean },
): Promise<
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
> {
  const flight = resolveCurrentFlightForActuation(id, options.invocationId);
  if (!flight) {
    return {
      ok: false,
      flightId: id,
      code: "not_found",
      detail: "Flight not found on this broker. Check the receipt's flight id and machine.",
    };
  }
  if (flight.state === "completed" || flight.state === "failed") {
    return { ok: true, cancelled: false, flightId: flight.id, state: flight.state, interrupted: false, method: null, transport: null };
  }
  if (flight.state === "cancelled" && flight.metadata?.workPlanSessionInterrupted === true) {
    const cached = lastFlightInterruptReceipts.get(flight.id);
    return {
      ok: true,
      cancelled: true,
      flightId: flight.id,
      state: "cancelled",
      interrupted: true,
      method: cached?.method ?? null,
      transport: cached?.transport ?? null,
      ...(cached?.detail ? { detail: cached.detail } : {}),
    };
  }

  const invocation = knownInvocations.get(flight.invocationId);
  const remoteHome = remoteFlightHomeNodeId(invocation, flight);
  if (remoteHome && !options.allowRemoteForward) {
    return {
      ok: false,
      flightId: flight.id,
      code: "not_found",
      detail: `Flight ${flight.id} is owned by ${remoteHome}, not this broker.`,
    };
  }

  lastFlightInterruptReceipts.delete(flight.id);
  const reason = options.reason ?? "Cancelled by operator.";
  const confirmed = await cancelWorkPlanFlight(flight.id, reason, {
    ...(options.force ? { force: true } : {}),
    ...(options.attribution ? { attribution: options.attribution } : {}),
  }).catch(() => false);
  const latest = journal.getCurrentFlightForInvocation(flight.invocationId)
    ?? journal.getFlight(flight.id)
    ?? flight;
  const receipt = lastFlightInterruptReceipts.get(latest.id) ?? lastFlightInterruptReceipts.get(flight.id);
  if (latest.state === "completed" || latest.state === "failed") {
    return { ok: true, cancelled: false, flightId: latest.id, state: latest.state, interrupted: false, method: null, transport: null };
  }
  if (confirmed) {
    return {
      ok: true,
      cancelled: true,
      flightId: latest.id,
      state: "cancelled",
      interrupted: latest.metadata?.workPlanSessionInterrupted === true,
      method: receipt?.method ?? null,
      transport: receipt?.transport ?? null,
      ...(receipt?.detail ? { detail: receipt.detail } : {}),
      ...(remoteHome ? { remoteForwarded: true } : {}),
    };
  }
  if (remoteHome) {
    return {
      ok: false,
      flightId: latest.id,
      code: "remote_unreachable",
      detail: `Could not confirm cancellation with remote host ${remoteHome}. Retry once the host is reachable.`,
    };
  }
  if (latest.state === "cancelled") {
    return {
      ok: true,
      cancelled: true,
      flightId: latest.id,
      state: "cancelled",
      interrupted: false,
      method: receipt?.method ?? null,
      transport: receipt?.transport ?? null,
      ...(receipt?.detail ? { detail: receipt.detail } : {}),
    };
  }
  return {
    ok: false,
    flightId: latest.id,
    code: "unconfirmed",
    detail: "Cancellation was not confirmed. Read flight get before retrying.",
  };
}

const recordSteer = createSteerRecorder({
  nodeId, createId: () => createRuntimeId("msg"),
  read: id => journal.getMessage(id), post: postConversationMessage,
  reservations: routeAliasDatabase ? new SqliteSteerIdempotencyStore(routeAliasDatabase) : undefined,
});

const lineageService = new LineageProjectionService({
  getFlight: (id) => journal.getFlight(id),
  getInvocation: (id) => journal.getInvocation(id),
  getWork: (id) => runtime.collaborationRecord(id),
  listMessages: () => Object.values(runtime.peek().messages),
  getShow: async (id) => {
    try { return await showStore.get(id); } catch { return null; }
  },
  getShowTombstone: (id) => showStore.tombstone(id),
  listShowsForFlight: (flightId) => showStore.listForFlight(flightId),
});

async function steerBrokerFlight(
  id: string,
  // Task follow-ups already post their own attributed conversation message.
  options: SteerOptions | { prompt: string; taskFollowup: true; requester?: ScoutAttribution; allowRemoteForward: boolean; requestId?: never },
): Promise<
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
> {
  const prompt = options.prompt.trim();
  if (!prompt) {
    return {
      ok: false,
      steered: false,
      flightId: id,
      code: "invalid_prompt",
      method: null,
      transport: null,
      reason: "invalid_prompt",
      detail: "A non-empty steer prompt is required.",
    };
  }
  const flight = resolveCurrentFlightForActuation(id);
  if (!flight) {
    return {
      ok: false,
      steered: false,
      flightId: id,
      code: "not_found",
      method: null,
      transport: null,
      detail: "Flight not found on this broker. Check the receipt's flight id and machine.",
    };
  }
  if (isTerminalFlightState(flight.state)) {
    return {
      ok: false,
      steered: false,
      flightId: flight.id,
      code: "flight_terminal",
      method: null,
      transport: null,
      reason: "flight_terminal",
      detail: `Flight ${flight.id} is already ${flight.state}; it cannot be steered mid-turn.`,
    };
  }

  const invocation = knownInvocations.get(flight.invocationId);
  const remoteHome = remoteFlightHomeNodeId(invocation, flight);
  if (remoteHome) {
    if (!options.allowRemoteForward) {
      return {
        ok: false,
        steered: false,
        flightId: flight.id,
        code: "not_found",
        method: null,
        transport: null,
        detail: `Flight ${flight.id} is owned by ${remoteHome}, not this broker.`,
      };
    }
    const peerNode = runtime.peek().nodes[remoteHome];
    if (!peerNode?.brokerUrl) {
      return {
        ok: false,
        steered: false,
        flightId: flight.id,
        code: "remote_unreachable",
        method: null,
        transport: null,
        detail: `Remote host ${remoteHome} has no reachable broker URL.`,
      };
    }
    try {
      const response = await daemonMeshPeerFetch(
        peerNode.brokerUrl,
        `/v1/mesh/flights/${encodeURIComponent(flight.id)}/steer`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt, requestId: options.requestId }),
          signal: AbortSignal.timeout(15_000),
          responseTimeoutMs: 15_000,
        },
      );
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (response.ok && payload?.ok === true && payload?.steered === true) {
        return {
          ok: true,
          steered: true,
          flightId: typeof payload.flightId === "string" ? payload.flightId : flight.id,
          method: typeof payload.method === "string" ? payload.method : null,
          transport: typeof payload.transport === "string" ? payload.transport : null,
          ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}),
          ...forwardedSteerReceipt(payload),
          remoteForwarded: true,
        };
      }
      const code = typeof payload?.code === "string" ? payload.code : "steer_failed";
      const mappedCode = (
        code === "not_found"
        || code === "flight_terminal"
        || code === "remote_unreachable"
        || code === "steer_unsupported"
        || code === "no_active_turn"
        || code === "ui_policy_denied"
        || code === "no_live_surface"
        || code === "invalid_prompt"
        || code === "external_cloud_approval_required"
      ) ? code : "steer_failed";
      // This host's copy of the flight, so an older peer's refusal still says what to do.
      const recovery = mappedCode === "steer_unsupported" ? steerRecovery(flight) : undefined;
      return {
        ok: false,
        steered: false,
        flightId: flight.id,
        code: mappedCode,
        method: typeof payload?.method === "string" ? payload.method : null,
        transport: typeof payload?.transport === "string" ? payload.transport : null,
        ...(typeof payload?.reason === "string" ? { reason: payload.reason } : {}),
        detail: recovery
          ? steerRefusalText(`Not sent: ${remoteHome} did not accept input during the turn.`, recovery)
          : typeof payload?.detail === "string"
            ? payload.detail
            : `Remote host ${remoteHome} refused flight steer (${response.status}).`,
        ...(recovery ? { recovery } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        steered: false,
        flightId: flight.id,
        code: "remote_unreachable",
        method: null,
        transport: null,
        detail: `Could not reach remote host ${remoteHome} to steer flight ${flight.id}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const endpoint = invocation ? resolveLocalEndpointForFlight(invocation, flight) : undefined;
  if (!endpoint) {
    return {
      ok: false,
      steered: false,
      flightId: flight.id,
      code: "no_active_turn",
      method: null,
      transport: null,
      reason: "no_active_turn",
      detail: `No local endpoint found for active flight ${flight.id}.`,
    };
  }
  const actuate = () => steerEndpointTurn(
    endpoint,
    prompt,
    { flightId: flight.id, invocationId: flight.invocationId },
    // A task follow-up gets no UI fallback, but a cloud session still needs to know who asks.
    "taskFollowup" in options
      ? brokerTurnActuatorDeps(undefined, false, options.requester)
      : brokerTurnActuatorDeps(options.attribution),
  );
  const steered: SteerResult = "taskFollowup" in options ? await actuate() : await recordSteer({
    target: "flight", sessionId: endpoint.sessionId ?? endpoint.id, flight,
    conversationId: invocation?.conversationId, options,
  }, actuate);
  if (steered.ok && steered.acted) {
    return {
      ok: true,
      steered: true,
      flightId: flight.id,
      ...(steered.messageId ? { messageId: steered.messageId } : {}),
      ...(steered.attribution ? { attribution: steered.attribution } : {}),
      method: steered.method,
      transport: steered.transport,
      ...(steered.detail ? { detail: steered.detail } : {}),
    };
  }
  const code = (
    steered.reason === "steer_unsupported"
    || steered.reason === "no_active_turn"
    || steered.reason === "ui_policy_denied"
    || steered.reason === "external_cloud_approval_required"
    || steered.reason === "no_live_surface"
    || steered.reason === "invalid_prompt"
  ) ? steered.reason : "steer_failed";
  const detail = steered.detail ?? `Could not steer flight ${flight.id}.`;
  const recovery = code === "steer_unsupported" ? steerRecovery(flight) : undefined;
  return {
    ok: false,
    steered: false,
    flightId: flight.id,
    code,
    method: steered.method,
    transport: steered.transport,
    ...(steered.reason ? { reason: steered.reason } : {}),
    detail: recovery ? steerRefusalText(detail, recovery) : detail,
    ...(recovery ? { recovery } : {}),
  };
}

function resolveSessionActuationTarget(
  rawSelector: string,
  options: { host?: string },
):
  | { kind: "local"; endpoint: AgentEndpoint }
  | { kind: "remote"; targetNodeId: string; peerNode: NodeDefinition; selector: string }
  | { kind: "not_found"; detail: string }
  | { kind: "remote_unreachable"; detail: string } {
  const snapshot = runtime.peek();
  const selector = rawSelector.trim();
  const parsedAddress = parseScoutSessionHostAddress(selector);
  const requestedHost = options.host?.trim() || parsedAddress?.host;

  if (requestedHost) {
    const localNode = snapshot.nodes[nodeId];
    const matchesLocal = localNode
      ? scoutNodeMatchesSessionHost(localNode, requestedHost)
      : requestedHost === nodeId;
    if (!matchesLocal) {
      const candidateNodeIds = sessionHostNodeIds(snapshot, requestedHost).filter((candidateId) => candidateId !== nodeId);
      const exactIdNode = snapshot.nodes[requestedHost];
      const remoteNodeId = candidateNodeIds[0] ?? (exactIdNode && exactIdNode.id !== nodeId ? exactIdNode.id : undefined);
      const peerNode = remoteNodeId ? snapshot.nodes[remoteNodeId] : undefined;
      if (!peerNode?.brokerUrl) {
        return {
          kind: "remote_unreachable",
          detail: `Host ${requestedHost} is not reachable on the mesh.`,
        };
      }
      return {
        kind: "remote",
        targetNodeId: peerNode.id,
        peerNode,
        selector: parsedAddress ? parsedAddress.handle : selector,
      };
    }
  }

  const allEndpoints = Object.values(snapshot.endpoints);
  const matchesEndpoint = (endpoint: AgentEndpoint): boolean =>
    endpointMatchesTargetSessionAddress(snapshot, endpoint, selector)
    || endpoint.id === selector
    || endpoint.sessionId === selector
    || endpoint.agentId === selector;

  const localMatches = allEndpoints.filter((endpoint) => endpoint.nodeId === nodeId && matchesEndpoint(endpoint));
  const preferredLocal = localMatches.find((endpoint) => endpoint.state === "active")
    ?? localMatches.find((endpoint) => endpoint.state === "idle")
    ?? localMatches[0];
  if (preferredLocal) {
    return { kind: "local", endpoint: preferredLocal };
  }

  const remoteMatches = allEndpoints.filter((endpoint) => endpoint.nodeId !== nodeId && matchesEndpoint(endpoint));
  const preferredRemote = remoteMatches.find((endpoint) => endpoint.state === "active")
    ?? remoteMatches.find((endpoint) => endpoint.state === "idle")
    ?? remoteMatches[0];
  if (preferredRemote) {
    const peerNode = snapshot.nodes[preferredRemote.nodeId];
    if (!peerNode?.brokerUrl) {
      return {
        kind: "remote_unreachable",
        detail: `Session ${selector} lives on ${preferredRemote.nodeId}, which has no reachable broker URL.`,
      };
    }
    return {
      kind: "remote",
      targetNodeId: peerNode.id,
      peerNode,
      selector,
    };
  }

  return {
    kind: "not_found",
    detail: `Session ${selector} was not found on this broker.`,
  };
}

/**
 * Resolve a session actuation target across both registered `AgentEndpoint`s
 * and purely observed external sessions (for example Codex Desktop or Claude
 * Desktop threads started directly outside Scout).
 */
async function resolveObservedSessionActuationTarget(
  rawSelector: string,
  options: { host?: string },
): Promise<
  | { kind: "local"; endpoint: AgentEndpoint; observedExternal?: boolean }
  | { kind: "remote"; targetNodeId: string; peerNode: NodeDefinition; selector: string }
  | { kind: "not_found"; detail: string }
  | { kind: "remote_unreachable"; detail: string }
> {
  const direct = resolveSessionActuationTarget(rawSelector, options);
  if (direct.kind !== "not_found") return direct;
  const selector = rawSelector.trim();
  if (!selector || options.host?.trim() || parseScoutSessionHostAddress(selector)?.host) {
    return direct;
  }

  for (const harness of ["codex", "claude"] as const) {
    const probed = await probeInPlace({ sessionId: selector, harness, requireExactHarness: true }).catch(() => null);
    if (probed?.live) {
      return {
        kind: "local",
        endpoint: makeObservedSessionEndpoint({ sessionId: selector, harness, nodeId }),
        observedExternal: true,
      };
    }
  }
  const codexTranscript = await findCodexTranscript(selector).catch(() => null);
  if (codexTranscript) {
    return {
      kind: "local",
      endpoint: makeObservedSessionEndpoint({ sessionId: selector, harness: "codex", nodeId }),
      observedExternal: true,
    };
  }
  const claudeRecord = await findLiveClaudeSession(selector).catch(() => null);
  if (claudeRecord) {
    return {
      kind: "local",
      endpoint: makeObservedSessionEndpoint({
        sessionId: selector,
        harness: "claude",
        nodeId,
        cwd: claudeRecord.cwd ?? undefined,
      }),
      observedExternal: true,
    };
  }
  const managedPrefix = selector.startsWith("session:managed-agents:")
    ? selector.slice("session:managed-agents:".length).trim()
    : null;
  const managedId = managedPrefix || selector;
  const managedMirror = findManagedAgentsMirrorFiles(managedId);
  if (
    managedMirror
    || (managedPrefix && resolveManagedAgentsApiConfig() !== null)
  ) {
    const meta = managedMirror ? readManagedAgentsSessionMeta(managedMirror.metaPath) : null;
    const origin = meta?.origin === "scout" ? "scout" : "external";
    return {
      kind: "local",
      endpoint: makeManagedAgentsSessionEndpoint({ sessionId: managedId, nodeId, origin }),
      observedExternal: origin !== "scout",
    };
  }
  const codexCloudPrefix = selector.startsWith("session:codex-cloud:")
    ? selector.slice("session:codex-cloud:".length).trim()
    : null;
  const codexCloudId = codexCloudPrefix || selector;
  const codexCloudMirror = findCodexCloudMirrorFiles(codexCloudId);
  if (codexCloudMirror || codexCloudPrefix) {
    const meta = codexCloudMirror ? readCodexCloudSessionMeta(codexCloudMirror.metaPath) : null;
    const origin = meta?.origin === "scout" ? "scout" : "external";
    return {
      kind: "local",
      endpoint: makeCodexCloudSessionEndpoint({
        sessionId: codexCloudId,
        nodeId,
        origin,
        model: meta?.model,
        envId: meta?.environmentId,
      }),
      observedExternal: origin !== "scout",
    };
  }
  return direct;
}

function isVerifiedLocalSessionId(sessionId: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  const snap = runtime.peek();
  for (const ep of Object.values(snap.endpoints)) {
    if (ep.nodeId !== nodeId) continue;
    if (ep.state === "offline" || ep.state === "stopped" || ep.state === "superseded") continue;
    if (
      ep.sessionId === trimmed
      || ep.id === trimmed
      || ep.metadata?.nativeSessionId === trimmed
      || ep.metadata?.externalSessionId === trimmed
    ) {
      return true;
    }
  }
  return false;
}

/** Settle a queued prompt as unsent when its author may not steer this cloud session. */
function refuseQueuedCloudSteer(
  endpoint: AgentEndpoint,
  sessionId: string,
  record: SessionControlOperationRecord,
  leaseId: string,
): boolean {
  const detail = externalCloudSteerRefusal({
    endpoint, sessionId, prompt: record.prompt ?? "", requesterId: record.attribution?.actorId, attribution: record.attribution,
  }, { steerApprovals: cloudSteerApprovals });
  if (!detail) return false;
  sessionControlLedger?.settle(record.id, leaseId, {
    status: "refused_nothing_sent", provedNothingSent: true, method: null, transport: endpoint.transport ?? null, detail,
  });
  return true;
}

async function drainSessionControlQueue(sessionId: string): Promise<boolean> {
  if (!sessionControlLedger) return false;
  const key = sessionId.trim();
  if (!key || drainingControlSessions.has(key) || !sessionControlLedger.hasPending(key, ["queue"])) {
    return false;
  }
  drainingControlSessions.add(key);
  try {
    const target = await resolveObservedSessionActuationTarget(key, {});
    if (target.kind === "local") {
      if (findActiveFlightForLocalEndpoint(target.endpoint, true)) return false;
      const harness = target.endpoint.harness === "codex" || target.endpoint.harness === "claude"
        ? target.endpoint.harness
        : null;
      if (harness) {
        const probe = await probeInPlace({
          sessionId: target.endpoint.sessionId ?? key,
          harness,
          requireExactHarness: true,
        }).catch(() => null);
        if (probe?.live && probe.activity !== "idle") return false;
      }
    }
    const claimed = sessionControlLedger.claimNextPendingForSession(key, {
      rung: "managed_protocol",
      intents: ["queue"],
    });
    if (!claimed) return false;
    const { record, leaseId } = claimed;
    const body = record.prompt ?? "";
    if (!body.trim()) {
      sessionControlLedger.settle(record.id, leaseId, { status: "cancelled", detail: "Empty prompt." });
      return false;
    }
    try {
      sessionControlLedger.markSubmitted(record.id, leaseId, {
        method: "queue:drain",
        transport: target.kind === "local" ? (target.endpoint.transport ?? "in_place") : "broker",
      });
      if (target.kind === "local" && target.endpoint.transport === ("managed_agents" as AgentEndpoint["transport"])) {
        const cloudSessionId = target.endpoint.sessionId ?? key;
        if (refuseQueuedCloudSteer(target.endpoint, cloudSessionId, record, leaseId)) return false;
        const res = await steerManagedAgentsSession(cloudSessionId, body);
        if (res.ok) {
          sessionControlLedger.settle(record.id, leaseId, {
            status: "accepted",
            method: "protocol:managed_agents_steer",
            transport: "managed_agents",
            detail: res.detail,
          });
          return true;
        }
        sessionControlLedger.settle(record.id, leaseId, {
          status: "refused_nothing_sent",
          method: null,
          transport: "managed_agents",
          detail: res.detail,
        });
        return false;
      }
      if (target.kind === "local" && target.endpoint.transport === ("codex_cloud" as AgentEndpoint["transport"])) {
        const cloudSessionId = typeof target.endpoint.metadata?.externalSessionId === "string"
          ? target.endpoint.metadata.externalSessionId
          : (target.endpoint.sessionId ?? key);
        if (refuseQueuedCloudSteer(target.endpoint, cloudSessionId, record, leaseId)) return false;
        const res = await steerCodexCloudSession(cloudSessionId, body);
        if (res.ok) {
          sessionControlLedger.settle(record.id, leaseId, {
            status: "accepted",
            method: "protocol:codex_cloud_steer",
            transport: "codex_cloud",
            detail: res.reply?.trim() || "Codex Cloud follow-up turn delivered.",
          });
          return true;
        }
        sessionControlLedger.settle(record.id, leaseId, {
          status: "refused_nothing_sent",
          method: null,
          transport: "codex_cloud",
          detail: res.error,
        });
        return false;
      }
      if (target.kind === "local" && target.observedExternal) {
        const harness = target.endpoint.harness === "codex" ? "codex" : "claude";
        const delivered = await deliverInPlace({
          sessionId: key,
          harness,
          body,
          requireExactHarness: true,
          mode: "submit",
          allowGuiFallback: record.allowUiFallback,
        });
        if (delivered.ok) {
          sessionControlLedger.settle(record.id, leaseId, {
            status: "confirmed",
            method: delivered.via,
            transport: delivered.via,
            detail: `Delivered queued follow-up to ${delivered.location}.`,
          });
          return true;
        }
        if (delivered.code === "busy" || delivered.code === "session_blocked") {
          sessionControlLedger.settle(record.id, leaseId, {
            status: "blocked",
            detail: "detail" in delivered ? delivered.detail : delivered.code,
          });
          return false;
        }
        if ("nothingSent" in delivered && delivered.nothingSent === true) {
          const policyDenied = delivered.detail.includes("ui_policy_denied");
          sessionControlLedger.settle(record.id, leaseId, {
            status: policyDenied ? "blocked" : "refused_nothing_sent",
            provedNothingSent: true,
            detail: delivered.detail,
          });
          return false;
        }
        sessionControlLedger.settle(record.id, leaseId, {
          status: "uncertain",
          detail: "detail" in delivered ? delivered.detail : delivered.code,
        });
        return false;
      }
      await deliveryAcceptanceService.accept({
        requestId: record.requestId,
        requesterId: record.actorId,
        requesterNodeId: nodeId,
        intent: "consult",
        body,
        target: { kind: "session_id", sessionId: key },
        targetSessionId: key,
        ensureAwake: true,
        labels: ["session-control-queue"],
      });
      sessionControlLedger.settle(record.id, leaseId, {
        status: "accepted",
        method: "broker:deliver",
        transport: "broker",
        detail: `Dispatched queued control item ${record.id}.`,
      });
      return true;
    } catch (error) {
      sessionControlLedger.settle(record.id, leaseId, {
        status: "uncertain",
        detail: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  } finally {
    drainingControlSessions.delete(key);
  }
}

async function claimSessionHookControl(
  sessionId: string,
  options: {
    event: "post_tool_use" | "stop" | "interrupt";
    harness?: string;
    toolName?: string;
    isSubagent?: boolean;
  },
): Promise<{
  action: "none" | "inject_context" | "stop_turn";
  operationId?: string;
  text?: string;
  stopReason?: string;
  drained?: boolean;
}> {
  // Never deliver main-session steers/stops into subagent tool calls.
  if (options.isSubagent) return { action: "none" };
  const sid = sessionId.trim();
  if (!sid || !sessionControlLedger) return { action: "none" };

  if (options.event === "stop") {
    // Stop is strictly an idle/drain trigger — never `decision: "block"`.
    const drained = await drainSessionControlQueue(sid).catch(() => false);
    if (followupQueueService?.hasQueued(sid)) {
      void drainSessionFollowupQueue(sid, { onlyIfIdle: false }).catch(() => undefined);
    }
    return { action: "none", drained };
  }

  // PostToolUse / Interrupt: atomically claim an urgent interrupt first, else a steer.
  const interruptClaim = sessionControlLedger.claimNextPendingForSession(sid, {
    rung: "hook_post_tool",
    intents: ["interrupt"],
  });
  if (interruptClaim) {
    sessionControlLedger.markSubmitted(interruptClaim.record.id, interruptClaim.leaseId, {
      method: "hook:post_tool_stop",
      transport: "hook",
    });
    sessionControlLedger.settle(interruptClaim.record.id, interruptClaim.leaseId, {
      status: "accepted",
      method: "hook:post_tool_stop",
      transport: "hook",
      detail: "Delivered stop_turn via PostToolUse hook.",
    });
    return {
      action: "stop_turn",
      operationId: interruptClaim.record.id,
      stopReason: interruptClaim.record.reason || "Interrupted via Scout session control.",
    };
  }

  const steerClaim = sessionControlLedger.claimNextPendingForSession(sid, {
    rung: "hook_post_tool",
    intents: ["steer"],
  });
  if (steerClaim && steerClaim.record.prompt) {
    sessionControlLedger.markSubmitted(steerClaim.record.id, steerClaim.leaseId, {
      method: "hook:post_tool_context",
      transport: "hook",
    });
    sessionControlLedger.settle(steerClaim.record.id, steerClaim.leaseId, {
      status: "accepted",
      method: "hook:post_tool_context",
      transport: "hook",
      detail: "Injected additionalContext via PostToolUse hook.",
    });
    return {
      action: "inject_context",
      operationId: steerClaim.record.id,
      text: steerClaim.record.prompt,
    };
  }

  return { action: "none" };
}

async function controlBrokerSession(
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
): Promise<{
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
}> {
  const target = await resolveObservedSessionActuationTarget(id, { host: options.host });
  if (target.kind === "not_found" || target.kind === "remote_unreachable") {
    return {
      ok: false,
      status: "refused_nothing_sent",
      sessionId: id,
      intent: options.intent,
      authorityTier: options.authorityTier,
      method: null,
      transport: null,
      code: target.kind,
      detail: target.detail,
    };
  }
  if (target.kind === "remote") {
    if (!options.allowRemoteForward) {
      return {
        ok: false,
        status: "refused_nothing_sent",
        sessionId: id,
        intent: options.intent,
        authorityTier: options.authorityTier,
        method: null,
        transport: null,
        code: "not_found",
        detail: `Session ${id} is owned by ${target.targetNodeId}, not this broker.`,
      };
    }
    try {
      const response = await daemonMeshPeerFetch(
        target.peerNode.brokerUrl!,
        `/v1/mesh/sessions/${encodeURIComponent(target.selector)}/control`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            intent: options.intent,
            ...(options.prompt ? { prompt: options.prompt } : {}),
            ...(options.urgent ? { urgent: true } : {}),
            ...(options.force ? { force: true } : {}),
            ...(options.reason ? { reason: options.reason } : {}),
            ...(options.requestId ? { requestId: options.requestId } : {}),
            ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
          responseTimeoutMs: 15_000,
        },
      );
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      return {
        ok: response.ok && payload?.ok === true,
        status: typeof payload?.status === "string" ? payload.status : (response.ok ? "accepted" : "refused_nothing_sent"),
        ...(typeof payload?.operationId === "string" ? { operationId: payload.operationId } : {}),
        sessionId: typeof payload?.sessionId === "string" ? payload.sessionId : id,
        nodeId: target.targetNodeId,
        intent: options.intent,
        authorityTier: options.authorityTier,
        method: typeof payload?.method === "string" ? payload.method : null,
        transport: typeof payload?.transport === "string" ? payload.transport : null,
        ...(typeof payload?.code === "string" ? { code: payload.code } : {}),
        ...(typeof payload?.detail === "string" ? { detail: payload.detail } : {}),
        remoteForwarded: true,
      };
    } catch (error) {
      return {
        ok: false,
        status: "refused_nothing_sent",
        sessionId: id,
        nodeId: target.targetNodeId,
        intent: options.intent,
        authorityTier: options.authorityTier,
        method: null,
        transport: null,
        code: "remote_unreachable",
        detail: `Could not reach remote host ${target.targetNodeId}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const resolvedSessionId = target.endpoint.sessionId ?? id;
  const knownTargetSessionIds = [
    id,
    target.endpoint.id,
    target.endpoint.sessionId,
    typeof target.endpoint.metadata?.externalSessionId === "string" ? target.endpoint.metadata.externalSessionId : undefined,
    typeof target.endpoint.metadata?.threadId === "string" ? target.endpoint.metadata.threadId : undefined,
    typeof target.endpoint.metadata?.sessionId === "string" ? target.endpoint.metadata.sessionId : undefined,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (isSelfTargetedControl({
    targetSessionId: resolvedSessionId,
    targetAgentId: target.endpoint.agentId,
    requesterSessionId: options.requesterSessionId,
    actorId: options.attribution.actorId,
    rootActorId: options.attribution.rootActorId,
    knownTargetSessionIds,
  })) {
    return {
      ok: false,
      status: "refused_nothing_sent",
      sessionId: resolvedSessionId,
      nodeId,
      intent: options.intent,
      authorityTier: options.authorityTier,
      method: null,
      transport: null,
      code: "self_target_forbidden",
      detail: "A session cannot issue control commands to itself.",
    };
  }
  const enqueued = sessionControlLedger?.enqueueOrGet({
    requestId: options.requestId,
    sessionId: resolvedSessionId,
    intent: options.intent,
    urgent: options.urgent,
    allowUiFallback: options.allowUiFallback,
    prompt: options.prompt ?? null,
    reason: options.reason ?? null,
    expectedTurnId: options.expectedTurnId ?? null,
    authorityTier: options.authorityTier,
    attribution: options.attribution,
    requesterSessionId: options.requesterSessionId ?? null,
    targetHarness: target.endpoint.harness ?? null,
    targetHolder: target.observedExternal ? "observed_external" : (target.endpoint.transport ?? null),
  });

  if (enqueued && !enqueued.inserted) {
    const prev = enqueued.record;
    if (prev.status === "accepted" || prev.status === "confirmed") {
      return {
        ok: true,
        status: prev.status,
        operationId: prev.id,
        sessionId: resolvedSessionId,
        nodeId,
        intent: options.intent,
        authorityTier: prev.authorityTier,
        method: prev.method,
        transport: prev.transport,
        ...(prev.detail ? { detail: prev.detail } : {}),
        record: prev,
      };
    }
    if (prev.status === "claimed") {
      return {
        ok: false,
        status: "claimed",
        operationId: prev.id,
        sessionId: resolvedSessionId,
        nodeId,
        intent: options.intent,
        authorityTier: prev.authorityTier,
        method: prev.method,
        transport: prev.transport,
        code: "operation_in_flight",
        detail: prev.detail ?? "Control operation is already in flight on another rung.",
        record: prev,
      };
    }
    if (prev.status === "submitted" || prev.status === "uncertain") {
      return {
        ok: false,
        status: "uncertain",
        operationId: prev.id,
        sessionId: resolvedSessionId,
        nodeId,
        intent: options.intent,
        authorityTier: prev.authorityTier,
        method: prev.method,
        transport: prev.transport,
        code: "control_delivery_uncertain",
        detail: prev.detail ?? "Prior control operation is uncertain; refusing blind replay.",
        record: prev,
      };
    }
  }

  const record = enqueued?.record;
  if (options.intent === "queue") {
    const drained = await drainSessionControlQueue(resolvedSessionId).catch(() => false);
    const updated = record ? sessionControlLedger?.get(record.id) ?? record : undefined;
    const uiDenied = !drained
      && (updated?.status === "blocked" || updated?.status === "refused_nothing_sent")
      && typeof updated.detail === "string" && updated.detail.includes("ui_policy_denied");
    const approvalNeeded = !drained && updated?.status === "refused_nothing_sent"
      && Boolean(updated.detail?.includes(CLOUD_STEER_APPROVAL_REQUIRED_CODE));
    return {
      ok: !uiDenied && !approvalNeeded,
      status: drained ? (updated?.status ?? "accepted") : (updated?.status ?? "queued"),
      ...(updated ? { operationId: updated.id, record: updated } : {}),
      sessionId: resolvedSessionId,
      nodeId,
      intent: "queue",
      authorityTier: options.authorityTier,
      method: updated?.method ?? null,
      transport: updated?.transport ?? null,
      ...(uiDenied ? { code: "ui_policy_denied" } : approvalNeeded ? { code: CLOUD_STEER_APPROVAL_REQUIRED_CODE } : {}),
      detail: drained
        ? (updated?.detail ?? "Delivered immediately because session was idle.")
        : (updated?.detail ?? "Durably queued until the active turn completes."),
    };
  }

  if (options.intent === "cancel") {
    const activeFlight = findActiveFlightForLocalEndpoint(target.endpoint, true);
    if (!activeFlight) {
      if (record) {
        const claim = sessionControlLedger?.claimForRung(record.id, { rung: "managed_protocol" });
        if (claim) {
          sessionControlLedger?.settle(record.id, claim.leaseId, {
            status: "refused_nothing_sent",
            detail: "No Scout flight is active for this session; use interrupt for observed external turns.",
          });
        }
      }
      return {
        ok: false,
        status: "refused_nothing_sent",
        ...(record ? { operationId: record.id } : {}),
        sessionId: resolvedSessionId,
        nodeId,
        intent: "cancel",
        authorityTier: options.authorityTier,
        method: null,
        transport: target.endpoint.transport ?? null,
        code: "no_active_flight",
        detail: "No Scout flight is active for this session; use intent \"interrupt\" to stop an external turn.",
      };
    }
    const claim = record ? sessionControlLedger?.claimForRung(record.id, { rung: "managed_protocol" }) : null;
    if (record && !claim) {
      const current = sessionControlLedger?.get(record.id) ?? record;
      return {
        ok: false,
        status: current.status,
        operationId: current.id,
        sessionId: resolvedSessionId,
        nodeId,
        intent: "cancel",
        authorityTier: options.authorityTier,
        method: current.method,
        transport: current.transport,
        code: "operation_in_flight",
        detail: "Control operation is already claimed or settled by another rung.",
        record: current,
      };
    }
    if (record && claim) sessionControlLedger?.markSubmitted(record.id, claim.leaseId, { method: "flight:cancel", transport: target.endpoint.transport ?? null });
    const cancelled = await cancelBrokerFlight(activeFlight.id, {
      reason: options.reason ?? "Cancelled via session control.",
      ...(options.force ? { force: true } : {}),
      attribution: options.attribution,
      allowRemoteForward: false,
    });
    if (record && claim) {
      sessionControlLedger?.settle(record.id, claim.leaseId, {
        status: cancelled.ok ? "confirmed" : "uncertain",
        method: cancelled.ok ? (cancelled.method ?? "flight:cancel") : null,
        transport: cancelled.ok ? (cancelled.transport ?? null) : null,
        detail: cancelled.detail ?? null,
      });
    }
    return {
      ok: cancelled.ok,
      status: cancelled.ok ? "confirmed" : "uncertain",
      ...(record ? { operationId: record.id, record: sessionControlLedger?.get(record.id) } : {}),
      sessionId: resolvedSessionId,
      nodeId,
      intent: "cancel",
      authorityTier: options.authorityTier,
      method: cancelled.ok ? (cancelled.method ?? "flight:cancel") : null,
      transport: cancelled.ok ? (cancelled.transport ?? null) : null,
      ...(!cancelled.ok ? { code: cancelled.code } : {}),
      ...(cancelled.detail ? { detail: cancelled.detail } : {}),
    };
  }

  if (options.intent === "interrupt") {
    const claim = record ? sessionControlLedger?.claimForRung(record.id, { rung: "managed_protocol" }) : null;
    if (record && !claim) {
      const current = sessionControlLedger?.get(record.id) ?? record;
      return {
        ok: false,
        status: current.status,
        operationId: current.id,
        sessionId: resolvedSessionId,
        nodeId,
        intent: "interrupt",
        authorityTier: options.authorityTier,
        method: current.method,
        transport: current.transport,
        code: "operation_in_flight",
        detail: "Control operation is already claimed or settled by another rung.",
        record: current,
      };
    }
    if (record && claim) {
      sessionControlLedger?.markSubmitted(record.id, claim.leaseId, {
        method: "session:interrupt",
        transport: target.endpoint.transport ?? null,
      });
    }
    let res: Awaited<ReturnType<typeof interruptBrokerSession>>;
    try {
      res = await interruptBrokerSession(resolvedSessionId, {
        ...(options.force ? { force: true } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
        attribution: options.attribution,
        allowUiFallback: options.allowUiFallback,
        allowRemoteForward: false,
      });
    } catch (error) {
      if (record && claim) {
        sessionControlLedger?.settle(record.id, claim.leaseId, {
          status: "uncertain",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
    if (record && claim) {
      const provedNothingSent = !res.ok && (
        res.code === "no_active_turn"
        || res.code === "turn_changed"
        || res.code === "ui_policy_denied"
        || res.code === "no_live_surface"
      );
      sessionControlLedger?.settle(record.id, claim.leaseId, {
        status: res.ok
          ? "confirmed"
          : res.reason === "session_blocked"
            ? "blocked"
            : provedNothingSent
              ? "refused_nothing_sent"
              : "uncertain",
        provedNothingSent,
        method: res.method,
        transport: res.transport,
        detail: res.detail ?? null,
      });
    }
    const updated = record ? sessionControlLedger?.get(record.id) : undefined;
    return {
      ok: res.ok,
      status: updated?.status ?? (res.ok ? "confirmed" : "refused_nothing_sent"),
      ...(updated ? { operationId: updated.id, record: updated } : {}),
      sessionId: resolvedSessionId,
      nodeId,
      intent: "interrupt",
      authorityTier: options.authorityTier,
      method: res.method,
      transport: res.transport,
      ...(!res.ok ? { code: res.code } : {}),
      ...(res.detail ? { detail: res.detail } : {}),
    };
  }

  // intent === "steer"
  const claim = record ? sessionControlLedger?.claimForRung(record.id, { rung: "managed_protocol" }) : null;
  if (record && !claim) {
    const current = sessionControlLedger?.get(record.id) ?? record;
    return {
      ok: false,
      status: current.status,
      operationId: current.id,
      sessionId: resolvedSessionId,
      nodeId,
      intent: "steer",
      authorityTier: options.authorityTier,
      method: current.method,
      transport: current.transport,
      code: "operation_in_flight",
      detail: "Control operation is already claimed or settled by another rung.",
      record: current,
    };
  }
  if (record && claim) {
    sessionControlLedger?.markSubmitted(record.id, claim.leaseId, {
      method: "session:steer",
      transport: target.endpoint.transport ?? null,
    });
  }
  let res: Awaited<ReturnType<typeof steerBrokerSession>>;
  try {
    res = await steerBrokerSession(resolvedSessionId, {
      prompt: options.prompt ?? "",
      requestId: options.requestId,
      ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
      attribution: options.attribution,
      allowUiFallback: options.allowUiFallback,
      allowRemoteForward: false,
    });
  } catch (error) {
    if (record && claim) {
      sessionControlLedger?.settle(record.id, claim.leaseId, {
        status: "uncertain",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
  if (record && claim) {
    const provedNothingSent = !res.ok && (
      res.code === "no_active_turn"
      || res.code === "turn_changed"
      || res.code === "steer_unsupported"
      || res.code === "ui_policy_denied"
      || res.code === "external_cloud_approval_required"
      || res.code === "no_live_surface"
    );
    sessionControlLedger?.settle(record.id, claim.leaseId, {
      status: res.ok
        ? "accepted"
        : res.reason === "session_blocked" || res.reason === "user_draft_present"
          ? "blocked"
          : provedNothingSent
            ? "refused_nothing_sent"
            : "uncertain",
      provedNothingSent,
      method: res.method,
      transport: res.transport,
      detail: res.detail ?? null,
    });
  }
  const updated = record ? sessionControlLedger?.get(record.id) : undefined;
  return {
    ok: res.ok,
    status: updated?.status ?? (res.ok ? "accepted" : "refused_nothing_sent"),
    ...(updated ? { operationId: updated.id, record: updated } : {}),
    sessionId: resolvedSessionId,
    nodeId,
    intent: "steer",
    authorityTier: options.authorityTier,
    method: res.method,
    transport: res.transport,
    ...(!res.ok ? { code: res.code } : {}),
    ...(res.detail ? { detail: res.detail } : {}),
  };
}

function findActiveFlightForLocalEndpoint(endpoint: AgentEndpoint, matchSession = false): FlightRecord | undefined {
  const snapshot = runtime.peek();
  const candidates = Object.values(snapshot.flights)
    .filter((flight) => !isTerminalFlightState(flight.state))
    .filter((flight) => {
      if (!matchSession && flight.targetAgentId === endpoint.agentId) return true;
      const traceSessionId = flightSessionTrace(flight).at(-1)?.sessionId;
      if (traceSessionId && (traceSessionId === endpoint.sessionId || endpointMatchesTargetSession(endpoint, traceSessionId))) {
        return true;
      }
      const dispatchAck = flight.metadata?.dispatchAck as { endpointId?: unknown } | undefined;
      if (dispatchAck?.endpointId === endpoint.id) return true;
      // An agent can have multiple live sessions. Never attach a steer to a
      // sibling conversation just because its flight started more recently.
      return !traceSessionId && !dispatchAck?.endpointId && flight.targetAgentId === endpoint.agentId;
    })
    .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0));
  return candidates[0];
}

async function interruptBrokerSession(
  id: string,
  options: { force?: boolean; reason?: string; expectedTurnId?: string; host?: string; attribution?: ScoutAttribution; allowUiFallback?: boolean; allowRemoteForward: boolean },
): Promise<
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
> {
  const target = await resolveObservedSessionActuationTarget(id, { host: options.host });
  if (target.kind === "not_found" || target.kind === "remote_unreachable") {
    return {
      ok: false,
      interrupted: false,
      sessionId: id,
      code: target.kind,
      method: null,
      transport: null,
      detail: target.detail,
    };
  }
  if (target.kind === "remote") {
    if (!options.allowRemoteForward) {
      return {
        ok: false,
        interrupted: false,
        sessionId: id,
        code: "not_found",
        method: null,
        transport: null,
        detail: `Session ${id} is owned by ${target.targetNodeId}, not this broker.`,
      };
    }
    try {
      const response = await daemonMeshPeerFetch(
        target.peerNode.brokerUrl!,
        `/v1/mesh/sessions/${encodeURIComponent(target.selector)}/interrupt`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...(options.force ? { force: true } : {}),
            ...(options.reason ? { reason: options.reason } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
          responseTimeoutMs: 15_000,
        },
      );
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (response.ok && payload?.ok === true) {
        return {
          ok: true,
          interrupted: payload.interrupted === true,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : id,
          nodeId: typeof payload.nodeId === "string" ? payload.nodeId : target.targetNodeId,
          method: typeof payload.method === "string" ? payload.method : null,
          transport: typeof payload.transport === "string" ? payload.transport : null,
          ...(typeof payload.cancelledFlightId === "string" ? { cancelledFlightId: payload.cancelledFlightId } : {}),
          ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
          ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}),
          remoteForwarded: true,
        };
      }
      const code = typeof payload?.code === "string" ? payload.code : "unconfirmed";
      const mappedCode = (
        code === "not_found"
        || code === "remote_unreachable"
        || code === "ui_policy_denied"
        || code === "no_live_surface"
        || code === "no_active_turn"
      ) ? code : "unconfirmed";
      return {
        ok: false,
        interrupted: false,
        sessionId: id,
        nodeId: target.targetNodeId,
        code: mappedCode,
        method: typeof payload?.method === "string" ? payload.method : null,
        transport: typeof payload?.transport === "string" ? payload.transport : null,
        ...(typeof payload?.reason === "string" ? { reason: payload.reason } : {}),
        detail: typeof payload?.detail === "string"
          ? payload.detail
          : `Remote host ${target.targetNodeId} refused session interrupt (${response.status}).`,
      };
    } catch (error) {
      return {
        ok: false,
        interrupted: false,
        sessionId: id,
        nodeId: target.targetNodeId,
        code: "remote_unreachable",
        method: null,
        transport: null,
        detail: `Could not reach remote host ${target.targetNodeId} to interrupt session ${id}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const endpoint = target.endpoint;
  const activeFlight = findActiveFlightForLocalEndpoint(endpoint, true);
  let cancelledFlightId: string | undefined;
  let flightReceipt: { interrupted: boolean; method: string | null; transport: string | null; detail?: string } | null = null;
  if (activeFlight) {
    const cancelRes = await cancelBrokerFlight(activeFlight.id, {
      reason: options.reason ?? "Session interrupted by operator.",
      ...(options.force ? { force: true } : {}),
      ...(options.attribution ? { attribution: options.attribution } : {}),
      allowRemoteForward: false,
    });
    if (cancelRes.ok && cancelRes.state === "cancelled") {
      cancelledFlightId = cancelRes.flightId;
      flightReceipt = {
        interrupted: cancelRes.interrupted === true,
        method: cancelRes.method ?? null,
        transport: cancelRes.transport ?? null,
        detail: cancelRes.detail,
      };
    }
  }

  if (flightReceipt?.interrupted && flightReceipt.method) {
    return {
      ok: true,
      interrupted: true,
      sessionId: endpoint.sessionId ?? endpoint.id,
      nodeId,
      method: flightReceipt.method,
      transport: flightReceipt.transport ?? endpoint.transport ?? null,
      ...(cancelledFlightId ? { cancelledFlightId } : {}),
      ...(flightReceipt.detail ? { detail: flightReceipt.detail } : {}),
    };
  }

  const direct = await interruptEndpointTurn(
    endpoint,
    {
      ...(cancelledFlightId ? { flightId: cancelledFlightId } : {}),
      ...(options.force ? { force: true } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
    },
    brokerTurnActuatorDeps(options.attribution, options.allowUiFallback === true),
  );
  if (direct.ok && direct.acted) {
    return {
      ok: true,
      interrupted: true,
      sessionId: endpoint.sessionId ?? endpoint.id,
      nodeId,
      method: direct.method,
      transport: direct.transport,
      ...(cancelledFlightId ? { cancelledFlightId } : {}),
      ...(direct.detail ? { detail: direct.detail } : {}),
    };
  }
  if (cancelledFlightId) {
    return {
      ok: true,
      interrupted: true,
      sessionId: endpoint.sessionId ?? endpoint.id,
      nodeId,
      method: flightReceipt?.method ?? direct.method,
      transport: flightReceipt?.transport ?? direct.transport ?? endpoint.transport ?? null,
      cancelledFlightId,
      ...(direct.reason ? { reason: direct.reason } : {}),
      detail: direct.detail ?? `Cancelled flight ${cancelledFlightId}.`,
    };
  }
  const code = (
    direct.reason === "ui_policy_denied"
    || direct.reason === "no_live_surface"
    || direct.reason === "no_active_turn"
    || direct.reason === "turn_changed"
  ) ? direct.reason : "unconfirmed";
  return {
    ok: false,
    interrupted: false,
    sessionId: endpoint.sessionId ?? endpoint.id,
    nodeId,
    code,
    method: direct.method,
    transport: direct.transport,
    ...(direct.reason ? { reason: direct.reason } : {}),
    detail: direct.detail ?? `No active turn could be interrupted for session ${endpoint.sessionId ?? endpoint.id}.`,
  };
}

async function steerBrokerSession(
  id: string,
  options: SteerOptions & { host?: string; expectedTurnId?: string; allowUiFallback?: boolean },
): Promise<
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
> {
  const prompt = options.prompt.trim();
  if (!prompt) {
    return {
      ok: false,
      steered: false,
      sessionId: id,
      code: "invalid_prompt",
      method: null,
      transport: null,
      reason: "invalid_prompt",
      detail: "A non-empty steer prompt is required.",
    };
  }
  const target = await resolveObservedSessionActuationTarget(id, { host: options.host });
  if (target.kind === "not_found" || target.kind === "remote_unreachable") {
    return {
      ok: false,
      steered: false,
      sessionId: id,
      code: target.kind,
      method: null,
      transport: null,
      detail: target.detail,
    };
  }
  if (target.kind === "remote") {
    if (!options.allowRemoteForward) {
      return {
        ok: false,
        steered: false,
        sessionId: id,
        code: "not_found",
        method: null,
        transport: null,
        detail: `Session ${id} is owned by ${target.targetNodeId}, not this broker.`,
      };
    }
    try {
      const response = await daemonMeshPeerFetch(
        target.peerNode.brokerUrl!,
        `/v1/mesh/sessions/${encodeURIComponent(target.selector)}/steer`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt, requestId: options.requestId }),
          signal: AbortSignal.timeout(15_000),
          responseTimeoutMs: 15_000,
        },
      );
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (response.ok && payload?.ok === true && payload?.steered === true) {
        return {
          ok: true,
          steered: true,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId : id,
          nodeId: typeof payload.nodeId === "string" ? payload.nodeId : target.targetNodeId,
          method: typeof payload.method === "string" ? payload.method : null,
          transport: typeof payload.transport === "string" ? payload.transport : null,
          ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}),
          ...forwardedSteerReceipt(payload),
          remoteForwarded: true,
        };
      }
      const code = typeof payload?.code === "string" ? payload.code : "steer_failed";
      const mappedCode = (
        code === "not_found"
        || code === "remote_unreachable"
        || code === "steer_unsupported"
        || code === "no_active_turn"
        || code === "ui_policy_denied"
        || code === "no_live_surface"
        || code === "invalid_prompt"
        || code === "external_cloud_approval_required"
      ) ? code : "steer_failed";
      return {
        ok: false,
        steered: false,
        sessionId: id,
        nodeId: target.targetNodeId,
        code: mappedCode,
        method: typeof payload?.method === "string" ? payload.method : null,
        transport: typeof payload?.transport === "string" ? payload.transport : null,
        ...(typeof payload?.reason === "string" ? { reason: payload.reason } : {}),
        detail: typeof payload?.detail === "string"
          ? payload.detail
          : `Remote host ${target.targetNodeId} refused session steer (${response.status}).`,
      };
    } catch (error) {
      return {
        ok: false,
        steered: false,
        sessionId: id,
        nodeId: target.targetNodeId,
        code: "remote_unreachable",
        method: null,
        transport: null,
        detail: `Could not reach remote host ${target.targetNodeId} to steer session ${id}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const endpoint = target.endpoint;
  const activeFlight = findActiveFlightForLocalEndpoint(endpoint, true);
  const actuate = () => steerEndpointTurn(
    endpoint,
    prompt,
    {
      ...(activeFlight ? { flightId: activeFlight.id, invocationId: activeFlight.invocationId } : {}),
      ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
    },
    brokerTurnActuatorDeps(options.attribution, options.allowUiFallback === true),
  );
  const invocation = activeFlight
    ? knownInvocations.get(activeFlight.invocationId)
    : undefined;
  const steered = await recordSteer({
    target: "session", sessionId: endpoint.sessionId ?? endpoint.id, flight: activeFlight,
    conversationId: invocation?.conversationId, options,
  }, actuate);
  if (steered.ok && steered.acted) {
    return {
      ok: true,
      steered: true,
      sessionId: endpoint.sessionId ?? endpoint.id,
      nodeId,
      ...(steered.messageId ? { messageId: steered.messageId } : {}),
      ...(steered.attribution ? { attribution: steered.attribution } : {}),
      method: steered.method,
      transport: steered.transport,
      ...(steered.detail ? { detail: steered.detail } : {}),
    };
  }
  const code = (
    steered.reason === "steer_unsupported"
    || steered.reason === "no_active_turn"
    || steered.reason === "turn_changed"
    || steered.reason === "ui_policy_denied"
    || steered.reason === "external_cloud_approval_required"
    || steered.reason === "no_live_surface"
    || steered.reason === "invalid_prompt"
  ) ? steered.reason : "steer_failed";
  return {
    ok: false,
    steered: false,
    sessionId: endpoint.sessionId ?? endpoint.id,
    nodeId,
    code,
    method: steered.method,
    transport: steered.transport,
    ...(steered.reason ? { reason: steered.reason } : {}),
    detail: steered.detail ?? `Could not steer session ${endpoint.sessionId ?? endpoint.id}.`,
  };
}

workOrchestrator = routeAliasDatabase
  ? new BrokerWorkOrchestrator({
      nodeId,
      operatorActorId,
      runs: new WorkRunStore(routeAliasDatabase),
      workSweeps,
      acceptDelivery: (request) => deliveryAcceptanceService.accept(request),
      cancelFlight: cancelWorkPlanFlight,
      prepareWorkerWorktree: createGitBakeoffWorktreePreparer(),
      upsertWorkItem: async (record) => { await recordCollaborationDurably(record, { planRoot: true }); },
      ...(rolePasses?.watch ? { watch: rolePasses.watch } : {}),
      getWorkItem: (workId) => runtime.collaborationRecord(workId),
      runtimeCatalog: () => runtimeCatalogService.current(),
      readHarnessAccounts: () => readHarnessAccounts(),
      getFlight: (flightId) => {
        const found = journal.getFlight(flightId) ?? runtime.flight(flightId);
        if (!found) return undefined;
        return journal.getCurrentFlightForInvocation(found.invocationId) ?? found;
      },
      readFlightReply: async (flight) => {
        const msgId = typeof flight.metadata?.taskFinalReplyMessageId === "string"
          ? flight.metadata.taskFinalReplyMessageId
          : null;
        if (msgId) {
          const msg = await readMessageRecord(runtime.peek().messages, msgId);
          if (msg?.body?.trim()) return msg.body.trim();
        }
        return flight.output?.trim() || flight.summary?.trim() || null;
      },
      resolveCrewRole: async (role, projectPath) => {
        const resolved = await resolveCrewRoleForAsk(role, { projectRoot: projectPath });
        if (!resolved.ok) return resolved.code === "role_unavailable" ? { unavailable: resolved.error } : null;
        return {
          role: resolved.role,
          harness: resolved.selectedSpec.harness,
          model: resolved.selectedSpec.model ?? null,
          reasoningEffort: resolved.selectedSpec.reasoningEffort ?? null,
          host: resolved.selectedHost ?? null,
        };
      },
      listConfiguredCrewRoles: async (projectPath) => {
        const state = loadCrewState({ projectRoot: projectPath });
        const out: Array<{ role: string; harness: string; model?: string | null; reasoningEffort?: string | null; host?: string | null }> = [];
        for (const role of Object.keys(state.roles)) {
          const resolved = await resolveCrewRoleForAsk(role, { state, projectRoot: projectPath });
          if (resolved.ok) {
            out.push({
              role: resolved.role,
              harness: resolved.selectedSpec.harness,
              model: resolved.selectedSpec.model ?? null,
              reasoningEffort: resolved.selectedSpec.reasoningEffort ?? null,
              host: resolved.selectedHost ?? null,
            });
          }
        }
        return out;
      },
      listReadyHarnesses: async () => {
        const snap = await loadHarnessCatalogSnapshot();
        return snap.entries
          .filter((entry) => entry.readinessReport.ready && entry.readinessReport.installed)
          .map((entry) => String(entry.sessionDefaults?.defaultHarness ?? entry.harness));
      },
    })
  : undefined;

let otlpReceiver: OtlpReceiverHandle | undefined;
const upstreamTelemetryProviders = createDefaultUpstreamProviders({
  host: hostname(),
  // ACP seats will be enabled once wired to real live ACP sessions.
  include: { acp: false, orca: true, otlp: false },
}).map(adaptUpstreamSessionProvider);
const telemetrySessionsService = new TelemetrySessionsService({
  nodeId,
  hostName: hostname(),
  snapshot: () => runtime.peek(),
  getOtlpReceiver: () => otlpReceiver,
  providers: upstreamTelemetryProviders,
  listApprovals: () => {
    const byId = new Map<string, TelemetryApprovalRecord>();
    for (const item of permissionService.listPending()) {
      byId.set(item.id, {
        id: item.id,
        sessionId: item.sessionId,
        harness: item.harness,
        summary: item.title || item.text,
        status: "pending",
        createdAt: item.createdAt,
        source: "permission_service",
        metadata: { actionKind: item.actionKind, risk: item.risk, projectRoot: item.projectRoot },
      });
    }
    for (const item of nativePermissions.pending()) {
      if (byId.has(item.requestId)) continue;
      byId.set(item.requestId, {
        id: item.requestId,
        sessionId: item.sessionId,
        status: "pending",
        source: "native_permission",
        metadata: { pid: item.pid },
      });
    }
    return [...byId.values()];
  },
});

function trustedMeshOrigin(id: string) {
  const node = runtime.node(id);
  return node?.meshId === meshId && httpMeshUrlsForNode(node).find(base => {
    let origin: URL;
    try { origin = new URL(base); } catch { return false; }
    return origin.protocol === "https:" && origin.pathname === "/" && !origin.search && !origin.hash
      && !origin.username && !origin.password && origin.href === origin.origin + "/"
      && brokerUrlTrustedOnlyFor(id, base);
  });
}

const memoryRadar = new MemoryRadarService({
  hostId: nodeId,
  fleet: () => {
    // Include offline enrollments in the report. Recheck the URL-to-key join
    // at dial time: discovery alone, or a URL shared by two nodes, is not trust.
    const peers = [...activeTrustedPeerNodeIds()].map(id => ({
      nodeId: id,
      get: async (path: string, signal: AbortSignal) => {
        const url = trustedMeshOrigin(id);
        if (!url) throw new Error("No authenticated memory radar route");
        return daemonMeshPeerFetch(url, path, { method: "GET", signal });
      },
    }));
    return { peers };
  },
});

const harnessLogin = createHarnessLoginManager();
const unixRequests = new WeakSet<object>();
const routeRequest = createBrokerHttpRouter({
  telemetry: { service: telemetrySessionsService },
  harnessLogin,
  proxyHarnessLogin: async (id, path, body) => {
    const peer = runtime.node(id);
    if (!peer?.brokerUrl || peer.meshId !== meshId || !brokerUrlTrustedOnlyFor(id, peer.brokerUrl)) {
      return { status: 403, body: { error: "remote_peer_not_trusted" } };
    }
    try {
      const result = await daemonMeshPeerFetch(peer.brokerUrl, path, {
        method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      return { status: result.status, body: await result.json() };
    } catch { return { status: 502, body: { error: "remote_login_unavailable" } }; }
  },
  workLifecycles,
  workHandoffs,
  workSweeps,
  workOrchestrator,
  hostMachineDispatch: createHostMachineDispatch({
    nodeId,
    node: (id) => runtime.node(id),
    readLocal: (options) => hostMachine.read(options),
    peerFetch: daemonMeshPeerFetch,
    resolveHost: resolveTrustedMeshHost,
    nodeForAgent: (target) => {
      const label = target.replace(/^@/u, "");
      const snapshot = runtime.peek();
      const agent = Object.values(agentDirectory(snapshot.agents))
        .find((candidate) => [candidate.id, candidate.handle, candidate.displayName].includes(label));
      return nodeRunningAgent(agent?.id ?? label);
    },
  }),
  nodeForAcceptedDelivery: (delivery) => {
    const agentId = delivery.flight?.targetAgentId ?? delivery.targetAgentId;
    return agentId ? nodeRunningAgent(agentId) ?? null : null;
  },
  cancelFlight: cancelBrokerFlight,
  steerFlight: steerBrokerFlight,
  interruptSession: interruptBrokerSession,
  steerSession: steerBrokerSession,
  controlSession: controlBrokerSession,
  listSessionControl: (sessionId, options) => sessionControlLedger?.listForSession(sessionId, options) ?? [],
  claimSessionHookControl,
  isVerifiedLocalSession: isVerifiedLocalSessionId,
  boards,
  workRetry,
  derivedRecords,
  tasks: taskService,
  shows: { store: showStore, snapshot: () => runtime.peek() },
  onRoleStageController: (controller) => { roleStageController = controller; },
  verifyTurnCredential: verifyTurnCredentialHere,
  workloadGrantDiscovery: {
    issuer: process.env.OPENSCOUT_WORKLOAD_ISSUER?.trim() || defaultWorkloadIssuer,
    jwks: readWorkloadSigningJwks,
    allowLoopbackHttp: true,
  },
  searchSessionKnowledge: searchLocalSessionKnowledge,
  posts: { store: postStore, shows: showStore, snapshot: () => runtime.peek(), authorName: postAuthorName, createAuthorName: createPostAuthorNamer },
  routines: { runner: routineRunner },
  trackers: { runner: trackerRunner },
  desk: { store: deskStore, onChanged: notifyDeskChanged },
  workspaceSuggestions: { service: workspaceSuggestionService },
  worktreeRetirement: { service: worktreeRetirement, inventory: worktreeInventory },
  defaultRadarMaxAgeSeconds: () => Math.round(resolveRuntimeLifecycleConfig().inactivityHours * 3_600),
  feedWork: sqliteDisabled ? {} : { read: readFeedWork },
  attachments: {
    service: attachmentService, nodeId,
    snapshot: () => runtime.peek(),
    notifyOperator: createOperatorAttachmentNotifier({
      service: () => attachmentService, operatorActorId,
      ensureOperator: () => ensureBrokerActorForDelivery(operatorActorId),
      conversation: (requesterId, targetAgentId) => ensureBrokerDeliveryConversation({ requesterId, targetAgentId }),
      requester: actorId => {
        const snapshot = runtime.peek();
        const endpoint = Object.values(snapshot.endpoints).find(e => e.agentId === actorId && (e.projectRoot || e.cwd));
        return { requesterName: brokerActorDisplayName(snapshot, actorId), projectRoot: endpoint?.projectRoot ?? endpoint?.cwd };
      },
      queueSignal: input => operatorAttentionService.queueOperatorSignal(input),
    }),
    uploadRequestBytes: localAdminKey ? 16 * 1024 * 1024 : 36 * 1024 * 1024,
    peerNode: keyId => {
      const peer = trustedPeerStore?.trustedPeer(keyId);
      return peer && !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now()) ? peer.nodeId : undefined;
    },
    // Use the existing exact-node host routing, with no additional fetch target.
    forward: input => forwardAttachmentHostRead(input),
  },
  requestReceipts,
  deliveryReceiptsOwnedByService: true,
  readFlight: async id => runtime.flight(id),
  readMessage: readDurableMessage,
  readHistoricalInvocationSnapshot: async id => durableStore.readInvocationSnapshot(id),
  mcpEvents,
  meshFeedback: new MeshFeedback({
    supportDirectory, identityAtStart,
    endpoint: process.env.OPENSCOUT_FEEDBACK_REPORT_URL ?? "https://api.openscout.app/api/feedback",
    health: () => {
      const tailscale = tailscaleStatusProbe.snapshot();
      return { ready: !shuttingDown, advertiseScope,
        tailscale: { unavailable: tailscale.value === null, running: tailscale.value?.running ?? null,
          stale: tailscale.stale, at: tailscale.at } };
    },
  }),
  permissionService,
  cloudSteerApprovals,
  reportPermissionDesktop: (report) => operatorAttentionService.reportPermissionDesktop(report),
  permissionClassifier,
  permissionChains: { view: chainView, resolveAgent: resolveChainAgent, stop: stopPermissionChain },
  coordination: routeAliasDatabase ? new CoordinationReads({
    reader: spineBridge.kernel.reader, mirror: spinePeerMirror, db: routeAliasDatabase,
    peers: activeTrustedPeerNodeIds, approvals: () => a2aApprovalStore.pendingSnapshot(), operator: operatorActorId,
    subscribe: (changed, scope) => {
      const spine = scope === "auxiliary" ? undefined : spineBridge.kernel.writer.subscribeHead(changed);
      const local = runtime.subscribe(event => {
        if (event.kind === "collaboration.upserted" || event.kind === "collaboration.event.appended") changed();
      });
      const access = meshAccessStore?.onGenerationChange(changed);
      if (scope === "auxiliary") dispatchObservers.add(changed);
      return () => { dispatchObservers.delete(changed); spine?.(); local(); access?.(); };
    },
  }) : undefined,
  decisionCards: decisionCardService,
  memoryRadar,
  memoryTrim: withDrainReadiness(memoryTrim, () => {
    const web = webControl.readChildServiceSnapshots().web;
    const { activeInvocations, activeFlights } = knownInvocations.stats();
    return {
      activeInvocations,
      activeFlights,
      activeTasks: activeInvocationTasks.size,
      // Count owned stdio process groups, not unrelated descendants.
      liveChildProcesses: ownedStdioProcessGroupCount(),
      managedWebServer: Boolean(web?.managed && (web.pid != null || web.state === "starting")),
      pendingDispatches: invocationDispatchService.pendingCount,
      pendingWrites: durableStore.pendingWrites,
    };
  }),
  isUnixRequest: request => unixRequests.has(request),
  deputyLedger,
  deputyEvaluator,
  taskReady: taskReadyService,
  nativePermissions,
  toolOutput: ({ harness, sessionId, cwd, toolName, output }) => ({
    suspicious: permissionSignals.observeOutput(`native:${harness}:${sessionId}`, cwd, output, toolName ? `${toolName} output` : "tool output"),
  }),
  operatorHub,
  sessionShares,

  harnessHooks: new HarnessHooks({
    scoutInvocation: resolveRuntimeScoutCliInvocation,
    lifecycle: lifecycleHooks,
  }),
  meshBridge: new MeshBridgeManagement({
    supportDirectory,
    lifecycle: async (action, phase) => {
      const event = { id: createRuntimeId("event"), kind: "mesh.bridge.lifecycle" as const,
        ts: Date.now(), actorId: operatorActorId, nodeId, payload: { action, phase } };
      controlStreams.streamRecordedEvent(event);
      publishControlEvent(event);
    },
  }),
  fileStream: createFileStreamHandler({
    nodeId,
    control: keyId => trustedPeerStore?.trustedPeer(keyId)?.tier === "control",
    forward: async (id, body, signal) => {
      const url = trustedMeshOrigin(id);
      if (!url) return new Response(null, { status: 403 });
      return daemonMeshPeerFetch(url, "/v1/mesh/tail/files", {
        method: "POST", signal, redirect: "error", headers: { "content-type": "application/json" }, body,
      });
    },
    conversations: {
      subscribe: changed => spineBridge.kernel.writer.subscribeConversationChanges(changed),
      read: (conversationId, remote) => {
        if (remote && !isLocalSharedConversation(
          spineBridge.kernel.reader.get("conversation", conversationId).record, nodeId)) return;
        // The viewer selected one exact conversation. Do not merge aliases
        // or scan the runtime roster. Keep its existing two-day preview.
        const since = Date.now() - 2 * 24 * 60 * 60 * 1000;
        const rows = journal.listMessages({ conversationId, limit: 6, since });
        return rows.filter(row => !remote || row.originNodeId === nodeId);
      },
    },
  }),
  meshPeerLinks: {
    changes: {
      reader: spineBridge.kernel.reader,
      subscribeHead: (listener) => spineBridge.kernel.writer.subscribeHead(listener),
      localNodeId: nodeId,
      peerGrantTier: (keyId) => trustedPeerStore?.trustedPeer(keyId)?.tier,
    },
    links: meshPeerLinks ?? undefined,
    mirror: spinePeerMirror,
  },
  meshApprovals: {
    share: meshApprovalShare, watch: meshApprovalWatch,
    config: {
      read: readMeshApprovals,
      write: config => writeMeshApprovalsConfig(meshApprovalsConfigFile, config),
      isActivePeer: keyId => (trustedPeerStore?.listTrustedPeers() ?? []).some(peer =>
        peer.keyId === keyId && !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now())),
    },
  },
  host,
  port,
  nodeId,
  meshId,
  operatorActorId,
  runtime,
  attributionSnapshot: () => runtime.peek(),
  journal,
  knownInvocations,
  brokerService,
  webControl,
  readHostInfo: currentHostInfo,
  hostInventory: createHostInventoryReader(async () => {
    // Loaded when first asked for; most runs never serve it.
    const { createHostInventoryDeps, inspectHostInventory, parseRuntimeHealth } = await import("./host-inventory/index.js");
    return inspectHostInventory({
      // The runtime's working directory is nobody's project.
      ...createHostInventoryDeps({ cwd: null }),
      brokerUrl: brokerControlUrl,
      // Read in process, not through a request to itself.
      runtimeHealth: async () => parseRuntimeHealth(await brokerService.readHealth()),
      webEntryEnvironment: () => process.env.OPENSCOUT_WEB_SERVER_ENTRY,
    });
  }),
  a2aService,
  a2aApprovalStore,
  brokerRepoTailService,
  getHarnessTopologySnapshot,
  getTailDiscovery,
  readTailSessionUsage,
  proxyRemoteTailRecent: async (remoteNodeId, url) => {
    const authority = runtime.node(remoteNodeId);
    if (!authority || authority.meshId !== meshId) {
      return { status: 404, body: { error: "remote_node_unknown" } };
    }
    if (!authority.brokerUrl) {
      return { status: 503, body: { error: "remote_broker_unavailable" } };
    }
    if (!brokerUrlTrustedOnlyFor(remoteNodeId, authority.brokerUrl)) {
      return { status: 403, body: { error: "remote_peer_not_trusted" } };
    }
    const forwardParams = new URLSearchParams();
    for (const key of ["sessionId", "query", "project", "cwd", "transcripts", "plain"] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) forwardParams.set(key, value);
    }
    for (const key of ["sources", "kinds"] as const) {
      for (const value of url.searchParams.getAll(key)) {
        forwardParams.append(key, value);
      }
    }
    const parsedLimit = Number.parseInt(url.searchParams.get("limit") ?? "40", 10);
    const boundedLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 40;
    forwardParams.set("limit", String(boundedLimit));
    const path = `/v1/mesh/tail/recent?${forwardParams.toString()}`;
    try {
      const forwarded = await daemonMeshPeerFetch(authority.brokerUrl, path, {
        method: "GET",
        signal: AbortSignal.timeout(10_000),
      });
      const body = await forwarded.json().catch(() => ({ error: "invalid_remote_tail_response" }));
      return { status: forwarded.status, body };
    } catch {
      return { status: 502, body: { error: "remote_tail_unreachable" } };
    }
  },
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
  resolveMeshSessionAddress: (input) =>
    resolveSessionAddressForPeer(runtime.peek(), nodeId, input, { isStale: isInactiveLocalAgent }),
  wakeMeshHarnessSession: async (input) => recordMeshSessionPeer(await wakeLocalSessionForBroker({
    nativeSessionId: input.nativeSessionId,
    // Peer-supplied harness rides in as a plain string; only a known kind narrows.
    ...(input.harness && (AGENT_HARNESSES as readonly string[]).includes(input.harness)
      ? { harness: input.harness as AgentHarness }
      : {}),
    ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    ...(input.forkIfLive === true ? { forkIfLive: true } : {}),
  }), input.peerKeyId),
  startMeshProjectSession: startMeshProjectSessionForPeer,
  threadEvents,
  handleCommand: brokerService.executeCommand,
  handleInvocationRequest: (request) => brokerService.invokeAgent!(request),
  deleteEndpoint: async (endpointId) => {
    await deleteEndpointDurably(endpointId);
  },
  recordFlight: recordFlightDurably,
  listReadCursorsForConversation,
  resolveReadCursor,
  recordReadCursor: recordReadCursorDurably,
  updateChatPreferences: readCursorStore.updatePreferences,
  setConversationTitle: durableRecords.setConversationTitle,
    updateConversationPins: durableRecords.updateConversationPins,
    setConversationThreading: durableRecords.setConversationThreading,
    setThreadArchived: (conversationId, archived, options) => agentThreadLock(conversationId, async () => {
      const result = await durableRecords.setThreadArchived(conversationId, archived, options);
      if (!result) return null;
      // Archiving ends the thread's unfinished work first, so no queued or
      // recovered dispatch brings its fork back once the fork is stopped.
      const unfinished = archived
        ? Object.values(runtime.peek().flights).filter((flight) => !isTerminalFlightState(flight.state)
          && knownInvocations.get(flight.invocationId)?.conversationId === conversationId)
        : [];
      const cancelledFlights: string[] = [];
      if (!options?.dryRun) {
        for (const flight of unfinished) {
          const ok = await cancelWorkPlanFlight(flight.id, `Thread ${conversationId} was archived.`).catch(() => false);
          if (ok) cancelledFlights.push(flight.id);
        }
      }
      // Archiving stops the thread's fork; a later message resumes it.
      const forks = archived
        ? agentThreadForkEndpoints(Object.values(runtime.peek().endpoints), result.conversation, nodeId)
        : [];
      const stoppedSessions: string[] = [];
      if (!options?.dryRun) {
        for (const endpoint of forks) {
          try {
            await shutdownLocalSessionEndpoint(endpoint);
            await persistEndpoint({ ...endpoint, state: "stopped", metadata: { ...endpoint.metadata, threadArchivedAt: result.archivedAt } });
            stoppedSessions.push(endpoint.id);
          } catch (error) {
            console.warn(`[openscout-runtime] could not stop thread fork ${endpoint.id}:`, error);
          }
        }
      }
      return {
        ...result,
        stoppedSessions: options?.dryRun ? forks.map((endpoint) => endpoint.id) : stoppedSessions,
        cancelledFlights: options?.dryRun ? unfinished.map((flight) => flight.id) : cancelledFlights,
      };
    }),
    agentThreadingSettings: {
      resolveAgentId: (label) => {
        const agents = runtime.peek().agents;
        if (agents[label]) return label;
        const wanted = label.replace(/^@/, "");
        const matches = Object.values(agents).filter((agent) =>
          agent.handle === wanted || agent.selector === label || agent.selector === `@${wanted}` || agent.defaultSelector === `@${wanted}`);
        return matches.length === 1 ? matches[0]!.id : undefined;
      },
      nodeId,
      findOperatorDirectConversation: (agentId) => findDirectConversation(runtime.peek(), operatorActorId, agentId),
      ensureOperatorDirectConversation: (agentId) => ensureBrokerDeliveryConversation({ requesterId: operatorActorId, targetAgentId: agentId }),
      readAgentThreading: readLocalAgentThreading,
      setAgentThreading: setLocalAgentThreading,
      setConversationThreading: durableRecords.setConversationThreading,
    },
    correctChatMessage: durableRecords.correctMessage,
    respondToChatQuestion: durableRecords.respondToChatQuestion,
  acknowledgeDeliveriesForReadCursor,
  deliveryAcceptanceService,
  rendezvousService,
  externalSessionService,
  vercelBoardService,
  boardStoreProvider,
  shareCustodyService,
  lineageService,
  followupQueueService,
  drainSessionFollowupQueue,
  presenceBus,
  readFleetProviderQuotas,
  observerSupervisor,
  roomConveneService,
  fallbackRunService,
  routeAliasService,
  agentRosterService,
  sessionNameService,
  integrationSetupService,
  integrationSlackDelivery,
  integrationSlackEvents,
  machines: machineService,
  readMeshDiagnostics: () => meshDiagnostics(tailscaleStatusProbe.read(), {
    nodeId, nodeName, meshId, advertiseScope, brokerUrl, seedUrls, discoveryIntervalMs,
  }),
  access: {
    access: meshAccessStore, nodeId, nodeKeyId: nodeIdentityKeyId,
    enforced: scopedAccessAvailable,
    legacyPeers: () => trustedPeerStore?.listTrustedPeers() ?? [],
    ingressPosture: () => inspectMeshAccessIngressPosture({ protectedLocalIngress: Boolean(localAdminKey),
      supportDirectory: resolveOpenScoutSupportPaths().supportDirectory, entrypoints: currentLocalNode().meshEntrypoints ?? [],
      tailscaleRuntimeListenerGuard: () => tailscaleListenerGuard.report() }),
    listAgents: () => Object.values(runtime.peek().agents).filter((agent) => agent.authorityNodeId === nodeId).map((agent) => {
      const roots = new Set(runtime.endpointsForAgent(agent.id, { nodeId }).map((endpoint) => brokerTargetProjectRoot(agent, endpoint)).filter((root): root is string => Boolean(root)));
      const metadataRoot = brokerTargetProjectRoot(agent, null);
      if (metadataRoot) roots.add(metadataRoot);
      // Ambiguous agent/project binding supplies no project authority.
      return { id: agent.id, displayName: agent.displayName, ...(roots.size === 1 ? { projectRoot: [...roots][0] } : {}) };
    }),
    ensureGuestActor: (actor) => upsertActorDurably(actor),
    openThread: ({ requesterId, targetAgentId }) => ensureBrokerDeliveryConversation({ requesterId, targetAgentId }),
    postMessage: (message) => postConversationMessage(message),
    invoke: (invocation) => handleInvocationRequest(invocation),
    existingInvocation: (id) => runtime.invocation(id),
    flightForInvocation: (id) => runtime.flightForInvocation(id),
  },
  guest: {
    sessions: externalSessionService,
    grants: guestGrantStore,
    nodeId,
    nodeKeyId: nodeIdentityKeyId,
    nodeCard: currentSignedNodeCard,
    ensureGuestTransport: async () => {
      if (!meshBindController || meshInstanceRefusal) return;
      await meshBindController.setGuestTransportActive(true);
    },
    onGuestGrantRevoked: async () => {
      if (!meshBindController || meshInstanceRefusal) return;
      if (!guestGrantStore?.hasActiveGrant(Date.now())) {
        await meshBindController.setGuestTransportActive(false);
      }
    },
    // Milestone one: only agents whose authority is this node. A guest ask is
    // never forwarded to, or recreated on, another node.
    listAgents: () => Object.values(runtime.peek().agents)
      .filter((agent) => agent.authorityNodeId === nodeId)
      .map((agent) => ({ id: agent.id, displayName: agent.displayName, ...(agent.handle ? { handle: agent.handle } : {}) })),
    ensureGuestActor: (actor) => upsertActorDurably(actor),
    openThread: ({ requesterId, targetAgentId }) => ensureBrokerDeliveryConversation({ requesterId, targetAgentId }),
    postMessage: (message) => postConversationMessage(message),
    invoke: (invocation) => handleInvocationRequest(invocation),
    existingInvocation: (invocationId) => runtime.invocation(invocationId),
    flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
  },
  meshPeerRead: createMeshPeerRead({
    nodes: () => Object.values(runtime.peek().nodes),
    localNodeId: nodeId,
    peerFetch: daemonMeshPeerFetch,
  }),
  meshPing: createMeshPing({
    nodes: () => Object.values(runtime.peek().nodes),
    peers: () => trustedPeerStore?.listTrustedPeers() ?? [],
    localNodeId: nodeId, meshId, identity: () => nodeIdentity,
    onVerifiedPeerCard: (card) => learnPeerPqKeyFromCard(card),
  }),
  meshTrust: {
    enrollment: trustEnrollmentService,
    rateLimiter: trustEndpointRateLimiter,
    nodeCard: currentSignedNodeCard,
    gateMode: effectiveGateMode,
    persistGrant: (grant) => {
      if (!trustedPeerStore) {
        return false;
      }
      if (meshAccessStore?.knownDevice(grant.keyId) || meshAccessStore?.knownPrincipal(grant.keyId)) return false;
      tellOperatorKeysSuperseded(grant, trustedPeerStore.upsertTrustedPeer(grant, { supersede: true }));
      return true;
    },
    peers: trustedPeerStore && {
      listTrustedPeers: () => trustedPeerStore.listTrustedPeers(),
      listHeldTrustedPeers: () => trustedPeerStore.listHeldTrustedPeers(),
      trustedPeer: (keyId) => trustedPeerStore.trustedPeer(keyId),
      revokeTrustedPeer: (keyId, at) => {
        const result = trustedPeerStore.revokeTrustedPeer(keyId, at);
        if (meshPeerLinks) meshPeerLinks.reconcile();
        else purgeRevokedPeerMirrors();
        return result;
      },
      restoreTrustedPeer: (keyId) => trustedPeerStore.restoreTrustedPeer(keyId),
      upsertTrustedPeer: (peer, options) => {
        const superseded = trustedPeerStore.upsertTrustedPeer(peer, options);
        tellOperatorKeysSuperseded(peer, superseded);
        return superseded;
      },
    },
  },
  meshBind: {
    applyScope: async (scope) => {
      if (!meshBindController) {
        throw new Error("mesh bind controller is not ready");
      }
      return meshBindController.applyScope(scope);
    },
    getState: () => meshBindController?.getState() ?? {
      scope: advertiseScope,
      port,
      tlsAddresses: [],
      endpoints: [brokerUrl],
      brokerUrl,
      tlsSpkiFingerprint: null,
      mdnsAdvertising: false,
      hasNonLoopbackListener: false,
    },
  },
  forwardHostWebRequest: forwardAttachmentHostRead,
  hostComputerProxy: {
    resolveHost: resolveTrustedMeshHost,
    forwardPeerRpc: (brokerBaseUrl, payload, { timeoutMs }) =>
      postMeshPeerJson<{ status: number; body: unknown }>(
        brokerBaseUrl,
        "/v1/mesh/computer/rpc",
        payload,
        daemonMeshPeerFetch,
        { timeoutMs },
      ),
  },
  forwardRouteAliasRequest: forwardOwnerRequest,
  openRolesDb: openRolesControlPlaneDb,
  publishEphemeralEvent: publishEphemeralRuntimeEvent,
  terminalSessions: () => sharedControlPlaneStore?.get() ?? null,
  runningRolePass: (assignmentId) => rolePasses?.runningPass(assignmentId) ?? null,
  ...(rolePasses ? { ensureRolePass: (assignmentId: string, run?: "always" | "if_changed") => rolePasses.ensure(assignmentId, run) } : {}),
  ...(rolePasses?.watch ? { watchers: rolePasses.watch } : {}),
});

function openRolesControlPlaneDb() {
  if (sqliteDisabled) return null;
  try {
    if (!rolesControlPlaneDb) {
      const require = createRequire(import.meta.url);
      const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
      rolesControlPlaneDb = new Database(dbPath);
      rolesControlPlaneDb.exec("PRAGMA busy_timeout = 2500;");
      rolesControlPlaneDb.exec("PRAGMA journal_mode = WAL;");
    }
    return rolesControlPlaneDb as never;
  } catch {
    return null;
  }
}

function createBrokerHttpServer(listener: LocalListenerKind): ReturnType<typeof createServer> {
  return createServer((request, response) => {
    observeSlowRequest(request, response, { source: "runtime" });
    if (listener === "unix" || isRuntimeLoopbackTcpSocket(request.socket, port)) localIngressSockets.set(request.socket, listener);
    // Mesh trust cone ingress gate: classifies the transport, and for remote
    // peers verifies the signed request before the router sees it (default
    // verify-warn: logs and allows). Unmatched local listeners retain local tier.
    meshIngressGate
      .gateHttpRequest(request, response, (gatedRequest) =>
        routeBrokerHttpRequest(gatedRequest, response, listener === "unix"))
      .catch((error) => {
        json(response, 500, {
          error: "internal_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      });
  });
}

async function routeBrokerHttpRequest(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  unixListener = false,
): Promise<void> {
  const rawUrl = request.url ?? "/";
  const gateTarget = spineBridge?.canonicalizeGateTarget(rawUrl) ?? rawUrl;
  if (!startupTrafficGate.admits(request.method, gateTarget)) {
    const startup = startupTrafficGate.snapshot();
    json(response, 503, {
      error: "broker_restoring",
      detail: startup.nextRetryAt !== undefined
        ? "Dispatch is paused while SQLite recovers. Scout retries automatically. Retry the same request ID once mutationsAdmitted is true."
        : "This route requires context that is still restoring. Registration and covered reads are available as reported by startup capabilities.",
      startup,
      retryable: true,
    });
    return;
  }
  if (unixListener) unixRequests.add(request);
  // The Spine mount handles command batches before the broker router. Apply
  // the same operator check to the canonical path and its mounted aliases.
  if (request.method?.toUpperCase() === "POST" && gateTarget.split("?")[0] === "/v1/commands") {
    if (!brokerAttributionRequiresOperator(request.transportContext)) {
      json(response, 403, { error: "operator_attribution_required" });
      return;
    }
    if (new URL(rawUrl, "http://localhost").pathname === "/v1/commands") {
      const { reader, writer } = spineBridge.kernel;
      await handleSpineNodeRequest({
        reader, writer,
        brokerCommand(payload) {
          if (!payload || typeof payload !== "object" || !("kind" in payload)
            || typeof payload.kind !== "string" || !CHANNEL_INVITE_COMMAND_KINDS.has(payload.kind)) return;
          return handleCommand(payload as ControlCommand);
        },
      }, request, response);
      return;
    }
  }
  if (v2HttpMount && await v2HttpMount(request as never, response as never, unixListener)) {
    return;
  }
  if (spineBridge && await spineBridge.handleNodeRequest(request, response)) {
    return;
  }
  await routeRequest(request, response).catch((error) => {
    json(response, 500, {
      error: "internal_error",
      detail: error instanceof Error ? error.message : String(error),
    });
  });
}

const server = createBrokerHttpServer("tcp");
const socketServer = createBrokerHttpServer("unix");
server.on("connection", (socket) => {
  if (!localAdminKey && isRuntimeLoopbackTcpSocket(socket, port)) tailscaleListenerGuard.trackConnection("tcp", socket);
});
socketServer.on("connection", (socket) => {
  if (!localAdminKey) tailscaleListenerGuard.trackConnection("unix", socket);
});
server.on("close", () => {
  unregisterActiveScoutBrokerService(brokerService);
});

// ─── tRPC over WebSocket — broker firehose endpoints ───────────────────────
// Mounted at /trpc. Tail and topology firehoses live here. Future endpoints
// (agent activity, control events) get added to broker-trpc-router.ts and
// consumers pick up the new procedures via end-to-end type inference.
//
// See docs/tail-firehose.md.

const wsRequire = createRequire(import.meta.url);
const { WebSocketServer } = wsRequire("ws") as typeof import("ws");

const trpcWss = new WebSocketServer({ noServer: true });

function handleBrokerUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const url = new URL(request.url || "/", `http://${host}:${port}`);
  if (url.pathname === "/trpc") {
    if (!startupTrafficGate.snapshot().mutationsAdmitted) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    // The WS upgrade bypasses the HTTP router, so the mesh gate runs here at
    // the server edge; on enforce-mode deny the gate answers and destroys the
    // socket itself.
    if (!meshIngressGate.gateUpgrade(request, socket)) {
      return;
    }
    try { brokerPrincipalAccess(request, "/trpc", operatorHub); }
    catch { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    trpcWss.handleUpgrade(request, socket, head, (ws) => {
      trpcWss.emit("connection", ws, request);
    });
    return;
  }
  socket.destroy();
}

server.on("upgrade", (request, socket, head) => {
  if (isRuntimeLoopbackTcpSocket(socket as { localPort?: number; localAddress?: string }, port)) localIngressSockets.set(socket, "tcp");
  handleBrokerUpgrade(request, socket, head);
});
socketServer.on("upgrade", (request, socket, head) => {
  localIngressSockets.set(socket, "unix");
  handleBrokerUpgrade(request, socket, head);
});

const trpcHandler = applyWSSHandler({
  wss: trpcWss,
  router: brokerRouter,
  createContext: () => ({}),
});

// Arm credential redaction (varlock .env.schema + declared credential env
// vars) and patch console.* before the broker emits any output. Best-effort:
// never throws, and the broker must boot even if varlock cannot load.
const secretRedaction = await bootstrapSecretRedaction({ patchConsole: true });
console.log(`[openscout-runtime] secret redaction armed (${secretRedaction.registered} value(s)${
  secretRedaction.schemaPath ? `, schema ${secretRedaction.schemaPath}` : ", no .env.schema found"
})`);

// Scout 0.7.2: say once, loudly, when this runtime runs with the classical
// emergency switch on; otherwise name the post-quantum posture.
{
  const pq = postQuantumStatus();
  if (pq.strict) {
    console.log(`[openscout-runtime] post-quantum: strict (mesh TLS ${pq.meshTlsGroups}, hybrid ML-DSA-65 signatures, Noise *hfs pairing, sealed push and hub v2); classical-only peers are refused`);
  } else {
    console.warn(`[openscout-runtime] WARNING: post-quantum enforcement is OFF (${pq.classicalAllowedBy}). Classical-only peers, phones and hub reporters are accepted. Unset it once every peer runs a post-quantum Scout release.`);
  }
}

const brokerSocketRebindGuard = createUnixSocketRebindGuard({
  socketPath: brokerSocketPath,
  getServer: () => socketServer,
  isStopping: () => shuttingDown,
  rebind: async () => {
    await closeServer(socketServer, 1_000);
    await listenUnixSocket(socketServer, brokerSocketPath);
  },
  log: (message) => console.warn(`[openscout-runtime] ${message}`),
});

try {
  // §11.3: plaintext always on loopback; mesh TLS listeners are added by the
  // bind controller (never a 0.0.0.0 plaintext default).
  await listenTcp(server, { host: tcpBindHost, port });
  await listenUnixSocket(socketServer, brokerSocketPath);
  if (eventsAuthority) publishLoopbackKey(eventsKeyFile(supportDirectory), eventsAuthority.key);
  brokerSocketRebindGuard.start();
  // Started only after the TCP bind proved this process owns the instance, so
  // a second runtime can never replace the live one's health socket.
  await healthResponder.start().then(
    () => healthResponder.markReady({ nodeId, brokerUrl }),
    (error) => console.warn("[openscout-runtime] health responder did not start; /health stays on the runtime sockets:", error),
  );
  // Not awaited: until it is ready, commits checkpoint inline as SQLite does by default.
  void walCheckpointer.start();
  tailscaleListenerGuard.start();
  startupTrafficGate.markListening();

  const bootstrapIdentityWrite = upsertNodeDurably(localNode, bootstrapProjectionOptions())
    .then(() => upsertActorDurably(systemActor, bootstrapProjectionOptions()))
    .catch((error) => {
      console.error("[openscout-runtime] bootstrap identity persistence failed:", error);
      throw error;
    });
  // Local registration needs the complete control replay and durable local
  // identity. Mesh binding/host-info publication can proceed afterward.
  await bootstrapIdentityWrite;
  startupTrafficGate.admitCore();
  console.log(`[openscout-runtime] startup core ready ${JSON.stringify(startupTrafficGate.snapshot())}`);


  function handleBrokerHttp(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ): void {
    meshIngressGate
      .gateHttpRequest(request, response, (gatedRequest) =>
        routeBrokerHttpRequest(gatedRequest, response))
      .catch((error) => {
        json(response, 500, {
          error: "internal_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      });
  }

  meshBindController = createMeshBindController({
    port,
    keyId: nodeIdentityKeyId,
    handleHttp: handleBrokerHttp,
    handleUpgrade: handleBrokerUpgrade,
    loopbackBrokerUrl: brokerControlUrl,
    supportDirectory,
    logger: console,
    hasActiveGuestGrant: () => Boolean(guestGrantStore?.hasActiveGrant(Date.now())),
    resolveGuestTlsAddresses: () => findMeshTlsBindAddresses(undefined, true),
    onStateChange: async (state) => {
      advertiseScope = state.scope;
      brokerUrl = state.brokerUrl;
      const nextNode = localNodeWithBindState(currentLocalNode(), state);
      Object.assign(localNode, nextNode);
      await upsertNodeDurably(nextNode, bootstrapProjectionOptions()).catch((error) => {
        console.warn("[openscout-runtime] mesh bind: failed to update node registry:", error);
      });
      await writeHostInfo().catch((error) => {
        console.warn("[openscout-runtime] mesh bind: failed to write .host-info:", error);
      });
    },
  });
  await meshBindController.start(bootAdvertiseScope);
  if (!meshInstanceRefusal && guestGrantStore?.hasActiveGrant(Date.now())) {
    await meshBindController.setGuestTransportActive(true).catch((error) => {
      console.warn(
        "[openscout-runtime] guest-only TLS startup bind deferred:",
        error instanceof Error ? error.message : String(error),
      );
    });
  }
  // Refresh mutable advertise/url from the controller's actual state.
  {
    const state = meshBindController.getState();
    advertiseScope = state.scope;
    brokerUrl = state.brokerUrl;
    Object.assign(localNode, localNodeWithBindState(localNode, state));
    await upsertNodeDurably(localNode, bootstrapProjectionOptions()).catch(() => undefined);
  }

  await writeHostInfo().catch((error) => {
    console.warn("[openscout-runtime] failed to write .host-info:", error);
  });
  const meshRendezvousConfig = meshInstanceRefusal ? undefined : resolveMeshRendezvousPublishConfig();
  if (meshRendezvousConfig) {
    meshRendezvousPublisher = startMeshRendezvousPublisher(currentLocalNode, {
      config: meshRendezvousConfig,
      logger: console,
    });
  }
  if (!meshInstanceRefusal && process.env.OPENSCOUT_A2A_DELIVERY_ENABLED !== "0") {
    a2aDeliveryWorker = createBrokerA2ADeliveryWorker({
      nodeId,
      brokerUrl,
      controlOrigin: process.env.OPENSCOUT_A2A_CONTROL_URL?.trim() || undefined,
      hostCredential: meshBridgeCredentialSource({ supportDirectory }),
      listEdgeExposures: () => a2aExposureReader.listEdgeRoutable(),
      a2aService,
      approvalStore: a2aApprovalStore,
      getFlight: (flightId) => runtime.flight(flightId),
      findFlightByEdgeTaskId: (edgeTaskId, workloadId, callerPrincipalId) =>
        Object.values(runtime.peek().flights).find(
          (flight) =>
            flight.metadata?.a2aEdgeTaskId === edgeTaskId
            && flight.metadata?.a2aWorkloadId === workloadId
            && flight.metadata?.a2aCallerPrincipalId === callerPrincipalId,
        ),
      log: (message) => console.log(message),
      warn: (message) => console.warn(message),
    });
    a2aDeliveryWorker.start();
  }
  startupTrafficGate.admitHistory();
  if (Number.isFinite(startupBoundaryTestDelayMs) && startupBoundaryTestDelayMs > 0) {
    await sleep(startupBoundaryTestDelayMs);
  }
  await bootstrapIdentityWrite;
  startupTrafficGate.admitMutations();
  rolePasses?.start();
  availabilityLog.transition("broker", "available", "ready", {
    pid: process.pid,
    detail: `broker listening on 127.0.0.1:${port} (scope: ${advertiseScope})`,
  });
  console.log(`[openscout-runtime] broker listening on 127.0.0.1:${port} (scope: ${advertiseScope}, url: ${brokerUrl})`);
  console.log(`[openscout-runtime] broker local socket ${brokerSocketPath}`);
  if (scoutbotProcessEnabled) scoutbotService.start();
  const bindState = meshBindController.getState();
  if (bindState.tlsAddresses.length > 0) {
    console.log(`[openscout-runtime] mesh TLS on ${bindState.tlsAddresses.map((a) => `https://${a}:${port}`).join(", ")}`);
  } else if (advertiseScope === "mesh") {
    console.warn(`[openscout-runtime] WARNING: mesh scope active but no non-loopback IPv4 (LAN/Tailscale) for TLS — peers cannot reach this broker until an interface is available.`);
  }
  console.log(`[openscout-runtime] node ${nodeId} in mesh ${meshId}`);
  console.log(`[openscout-runtime] mesh trust: keyId ${nodeIdentityKeyId} fingerprint ${nodeIdentityFingerprint} (gate: ${effectiveGateMode()})`);
  console.log(`[openscout-runtime] spine ${spineBridge.dbPath} (seq ${spineBridge.kernel.reader.head().seq})`);
  console.log(`[openscout-runtime] sqlite ${sqliteDisabled ? "disabled" : dbPath}`);
} catch (error) {
  startupTrafficGate.fail(error);
  availabilityLog.transition("broker", "unavailable", "startup_failed", {
    pid: process.pid,
    detail: error instanceof Error ? error.message : String(error),
  });
  console.error("[openscout-runtime] startup failed", startupTrafficGate.snapshot());
  unregisterActiveScoutBrokerService(brokerService);
  await Promise.all([closeServer(socketServer), closeServer(server)]).catch(() => undefined);
  if (isAddressInUse(error)) {
    const existing = await probeExistingBroker();
    if (existing) {
      console.log(`[openscout-runtime] broker already running on ${brokerUrl}`);
      console.log(`[openscout-runtime] node ${existing.nodeId} in mesh ${existing.meshId ?? "unknown"}`);
      process.exit(0);
    }

    console.error(`[openscout-runtime] port ${port} is already in use by another process on ${host}`);
    process.exit(1);
  }

  throw error;
}

const MB = 1024 * 1024;
const storageFileLabels: Record<string, string> = {
  spine: "spine", spineWal: "spine log", database: "database", databaseWal: "database log",
};
/** Raise or clear the flags of work that can fall behind. Health stays up. */
function reportStorageHealthFlags(): void {
  const storage = storageMonitor.status();
  const over = Object.entries(storage.files).filter(([, file]) => file.aboveWarning)
    .map(([name, file]) => `${storageFileLabels[name] ?? name} ${Math.round(file.bytes / MB)} MB over its ${Math.round(file.warningBytes / MB)} MB limit`);
  if (storage.state === "critical" && storage.freeDiskBytes !== null) {
    over.unshift(`free disk ${Math.round(storage.freeDiskBytes / MB)} MB, below the ${Math.round(storage.minimumFreeDiskBytes / MB)} MB reserve for durable writes`);
  }
  healthResponder.report("storage", over.length ? over.join("; ") : null);
  const maintenance = storageMaintenance.status();
  healthResponder.report("storage_maintenance", maintenance.phase === "error" ? describeRuntimeFault(maintenance.lastError ?? "failed") : null);
  healthResponder.report("storage_budget", describeStateStorageBudgetHealth(stateStorageBudget.status()));
  reportDependencyLinks();
}
let dependencyLinksCheckedAt = 0;
/** Another checkout's install can relink this checkout's packages while the runtime runs. */
function reportDependencyLinks(): void {
  const root = runtimeCheckoutRoot();
  if (!root || process.env.OPENSCOUT_DEPENDENCY_LINK_GUARD === "0") return;
  if (Date.now() - dependencyLinksCheckedAt >= 60_000) {
    dependencyLinksCheckedAt = Date.now();
    try {
      const report = inspectDependencyLinks(root);
      const repaired = report.escaped.filter(item => item.repaired).length;
      if (repaired) console.warn(`[openscout-runtime] relinked ${repaired} dependency link(s) that pointed into another checkout`);
      recordDependencyLinkReport(report);
    } catch (error) {
      console.warn("[openscout-runtime] dependency link check failed:", error);
    }
  }
  const report = lastDependencyLinkReport();
  healthResponder.report("dependencies", report ? describeDependencyLinkReport(report) : null);
}
const refreshStorageStatus = () => Promise.all([
  storageMonitor.refresh(),
  stateStorageBudget.refreshIfDue(),
]).then(reportStorageHealthFlags, (error) => {
  console.warn("[openscout-runtime] storage status refresh failed:", error);
});
void refreshStorageStatus();
setInterval(() => { void refreshStorageStatus(); }, 30_000).unref();

// Lifecycle hook: keep an installed script current, and replay the events it
// spooled while the runtime was down. Never touches the flight path.
let lifecycleSpoolBusy = false;
const replaySpooledLifecycle = async () => {
  if (lifecycleSpoolBusy) return;
  lifecycleSpoolBusy = true;
  try {
    const { replayed, dropped } = await replayLifecycleSpool(lifecycleHooks.spoolPath, async (spooled) => {
      const resolved = resolveRawLifecycle(spooled.harness, spooled.point, nodeId);
      if (!resolved) return;
      await onLifecycle({ ...resolved, input: spooled.input, nodeId, meta: spooled.meta, replayedAt: spooled.at,
        ...(spooled.inputError !== undefined ? { inputError: spooled.inputError } : {}) });
    });
    if (replayed || dropped) console.log(`[lifecycle] spool: replayed ${replayed}, dropped ${dropped} past the age limit`);
  } catch (error) {
    console.warn("[lifecycle] spool replay failed:", error);
  } finally {
    lifecycleSpoolBusy = false;
  }
};
void lifecycleHooks.refreshScript()
  .then(wrote => { if (wrote) console.log("[lifecycle] updated the hook script"); })
  .catch(error => console.warn("[lifecycle] hook script refresh failed:", error))
  .finally(() => { void replaySpooledLifecycle(); });
setInterval(() => { void replaySpooledLifecycle(); }, 30_000).unref();

// A hook that could not reach the runtime denied its call and left a note. Report each one now that the runtime is back.
let permissionRefusalSpoolBusy = false;
const reportSpooledRefusals = async () => {
  if (permissionRefusalSpoolBusy) return;
  permissionRefusalSpoolBusy = true;
  try {
    const reported = await drainPermissionRefusals((refusal) => permissionRefusals.reportSpooled(refusal));
    if (reported) console.log(`[openscout-runtime] reported ${reported} permission refusal(s) made while the runtime was away`);
  } catch (error) {
    console.warn("[openscout-runtime] permission refusal notes not reported yet:", error);
  } finally {
    permissionRefusalSpoolBusy = false;
  }
};
void reportSpooledRefusals();
setInterval(() => { void reportSpooledRefusals(); }, 30_000).unref();

otlpReceiver = localAdminKey ? undefined : await startBrokerOtlpReceiver(controlHome);
const otlpTracing = configureOtlpTracingFromEnv(process.env, { serviceName: "openscout-runtime", nodeId });

function recoverStartupWork(): void {
  if (shuttingDown) return;
  recoverInvocationResultReplies();
  recoverTerminalReports();
  recoverTerminalWorkPromotions();
  void workOrchestrator?.reconcileActiveRuns().catch(error => console.warn("[openscout-runtime] work orchestrator reconciliation incomplete:", error));
  void reconcileExistingFailedWork()
    .catch(error => console.warn("[openscout-runtime] failed-work reconciliation incomplete:", error))
    .then(() => {
      if (shuttingDown) return;
      return reconcileInactiveCollaborationWork("startup").catch(error =>
        console.warn("[openscout-runtime] collaboration lifecycle reconciliation incomplete:", error),
      );
    });
  // Pending derivations are computed from records, so one pass finds what a restart left.
  derivedRecords.kick();
  // Reconcile persisted external attempts without repeating a provider send.
  void externalSessionService.recover(knownInvocations.listRelevantForRecovery())
    .then((failed) => { if (failed.length) console.error("[openscout-runtime] external session recovery incomplete", failed); })
    .catch((error) => console.error("[openscout-runtime] external session recovery failed", error));
  replyCompletionRecovery.recover()
    .then(() => bootstrapRegisteredLocalAgents())
    .then(() => {
      void workHandoffs.recoverSending().catch(error => console.warn("[openscout-runtime] handoff recovery incomplete:", error));
      return dispatchRecoveryService.recoverQueuedFlights({ reason: "startup" });
    })
    .catch((error) => {
      console.error("[openscout-runtime] local agent bootstrap or dispatch recovery failed:", error);
    });
  replyCompletionRecovery.recover().then(() => reconcileStaleWorkingFlights()).catch((error) => {
    console.error("[openscout-runtime] stale flight reconciliation failed:", error);
  });
  // A delivery can age past its grace period without any registry change.
  const sweepDeliveries = () => {
    if (shuttingDown) return;
    void reconcileStaleLocalDeliveries().catch((error) => {
      console.error("[openscout-runtime] stale delivery reconciliation failed:", error);
    });
  };
  sweepDeliveries();
  setInterval(sweepDeliveries, 60_000).unref();
  reconcilePermissionRequests("startup");
  void decisionCardService?.resume().catch((error) => {
    console.error("[openscout-runtime] decision card startup pass failed:", error);
  });
  sweepRegistryRetention()
    .catch((error) => {
      console.error("[openscout-runtime] initial registry retention sweep failed:", error);
    })
    .then(() => {
      if (!shuttingDown) {
        storageMaintenance.start();
        void applyScoutStorageHygiene(resolveOpenScoutSupportPaths());
      }
    });
  sweepAndCompactMeshNodes();
  relayAgentReaper.sweep("startup")
    .catch((error) => {
      console.error("[openscout-runtime] startup relay-agent sweep failed:", error);
    })
    .then(() => {
      if (shuttingDown) return;
      return fieldInactivityReaper.sweep("startup").catch((error) => {
        console.error("[openscout-runtime] startup field inactivity sweep failed:", error);
      });
    });
  routeAliasService?.sweepExpired();
  reconcileAgentRoster("startup");
}

function sweepAndCompactMeshNodes(): void {
  if (!trustedPeerStore) return;
  try {
    const result = trustedPeerStore.compactAndPruneMeshNodes({ localNodeId: nodeId });
    if (result.rehomedNodeCount > 0 || result.prunedNodeCount > 0) {
      console.log(
        `[openscout-runtime] mesh node compaction: rehomed ${result.rehomedNodeCount} node(s), pruned ${result.prunedNodeCount} ghost row(s)`,
      );
    }
  } catch (error) {
    console.error("[openscout-runtime] mesh node compaction failed:", error);
  }
}

// Heartbeat for relay-agent watchdogs: relays self-terminate once this file's
// mtime goes stale, so a dead runtime cannot leave live relay processes behind.
try {
  touchBrokerRuntimeHeartbeat();
} catch (error) {
  console.warn("[openscout-runtime] unable to write runtime heartbeat:", error);
}
setInterval(() => {
  try {
    touchBrokerRuntimeHeartbeat();
  } catch (error) {
    console.warn("[openscout-runtime] unable to refresh runtime heartbeat:", error);
  }
}, runtimeHeartbeatIntervalMs).unref();

// Run the same startup work exactly once after ordinary or delayed admission.
function startBrokerCoordination(): void {
  startPresenceSampling();
  registerActiveScoutBrokerService(brokerService);
  peerDelivery.start();
  routineRunner.start();
  trackerRunner.start();
  roleStageController?.startBackgroundLoop(300_000);
  worktreeRetirement.start();
  setTimeout(recoverStartupWork, 0).unref();

  if (!meshInstanceRefusal) {
    meshDiscoveryService.discoverPeers().catch((error) => {
      console.error("[openscout-runtime] initial mesh discovery failed:", error);
    });
  }

  if (!meshInstanceRefusal && Number.isFinite(discoveryIntervalMs) && discoveryIntervalMs > 0) {
    setInterval(() => {
      meshDiscoveryService.discoverPeers().catch((error) => {
        console.error("[openscout-runtime] periodic mesh discovery failed:", error);
      });
    }, discoveryIntervalMs).unref();
  }

  if (Number.isFinite(localAgentSyncIntervalMs) && localAgentSyncIntervalMs > 0) {
    setInterval(() => {
      syncRegisteredLocalAgentsIfChanged("periodic").catch((error) => {
        console.error("[openscout-runtime] periodic local agent sync failed:", error);
      });
    }, localAgentSyncIntervalMs).unref();
  }

  if (Number.isFinite(registryRetentionSweepIntervalMs) && registryRetentionSweepIntervalMs > 0) {
    setInterval(() => {
      sweepRegistryRetention().catch((error) => {
        console.error("[openscout-runtime] periodic registry retention sweep failed:", error);
      });
    }, Math.max(60_000, registryRetentionSweepIntervalMs)).unref();
  }

  if (Number.isFinite(relayAgentSweepIntervalMs) && relayAgentSweepIntervalMs > 0) {
    setInterval(() => {
      if (shuttingDown) return;
      relayAgentReaper.sweep("periodic").catch((error) => {
        console.error("[openscout-runtime] periodic relay-agent sweep failed:", error);
      });
    }, Math.max(60_000, relayAgentSweepIntervalMs)).unref();
  }

  if (Number.isFinite(fieldInactivitySweepIntervalMs) && fieldInactivitySweepIntervalMs > 0) {
    setInterval(() => {
      if (shuttingDown) return;
      fieldInactivityReaper.sweep("periodic").catch((error) => {
        console.error("[openscout-runtime] periodic field inactivity sweep failed:", error);
      });
      reconcileInactiveCollaborationWork("periodic").catch((error) => {
        console.warn("[openscout-runtime] periodic collaboration lifecycle sweep failed:", error);
      });
    }, Math.max(60_000, fieldInactivitySweepIntervalMs)).unref();
  }

  // Share macOS pressure evidence with launch admission. Under critical
  // pressure reclaim all eligible idle workers, not just the excess over cap.
  if (process.platform === "darwin" && relayAgentSweepIntervalMs > 0) {
    setInterval(() => {
      if (shuttingDown) return;
      void readMacHostPressure().catch(() => undefined).then((pressure) => {
        if (pressure === "critical" && !shuttingDown) return relayAgentReaper.sweep("pressure");
      }).catch((error) => console.warn("[openscout-runtime] memory-pressure idle sweep failed:", error));
    }, 30_000).unref();
  }

  setInterval(() => reconcilePermissionRequests("periodic"), 60_000).unref();

  // The flight supervisor: each node watches the flights it runs on a fixed
  // clock (docs/specs/flight-supervisor.md).
  setInterval(() => {
    flightLifecycleService.superviseFlights().catch((error) => {
      console.error("[openscout-runtime] flight supervisor tick failed:", error);
    });
  }, DEFAULT_SUPERVISOR_DEADLINES.tickIntervalMs).unref();

  // Periodic mesh node compaction sweep to prune Bonjour collision sediments
  setInterval(() => {
    sweepAndCompactMeshNodes();
  }, 15 * 60_000).unref();

  // The serialized maintenance service schedules prompt bounded catch-up while
  // progress continues, then sleeps between idle checks. No interval can queue
  // overlapping scans or retain a promise backlog behind slow storage.

  // Backstop retry for queued deliveries with no endpoint event to wake them —
  // deferred thread_held_externally parks and any flight whose attach event was
  // missed. Deferrals gate per-invocation cadence inside the recovery service.
  setInterval(() => {
    recoverInvocationResultReplies();
    recoverTerminalReports();
    recoverTerminalWorkPromotions();
    replyCompletionRecovery.recover()
      .then(() => dispatchRecoveryService.recoverQueuedFlights({ reason: "queued_retry_sweep" })).catch((error) => {
      console.error("[openscout-runtime] queued dispatch retry sweep failed:", error);
    });
  }, 60_000).unref();

  slackWorkerSupervisor?.start();
  void vercelBoardService?.start().catch(error => console.error("[openscout-runtime] Vercel Board adapter did not start:", error));
  void observerSupervisor.start().catch(error => console.error("[openscout-runtime] Declarative observer supervisor did not start:", error));
  roomConveneService.start();
  fallbackRunService.start();
  hubCollector?.start();
  managedAgentsPuller?.start();
  codexCloudPuller?.start();
  if (routeAliasService) {
    routeAliasSweepTimer = setInterval(() => {
      routeAliasService.sweepExpired();
    }, 60_000);
    routeAliasSweepTimer.unref();
  }
  if (agentRosterService) {
    agentRosterTimer = setInterval(() => reconcileAgentRoster("periodic"), 60_000);
    agentRosterTimer.unref();
  }
}

async function shutdownBroker(exitCode = 0, detail = "broker shutdown"): Promise<void> {
  derivedRecords.stop();
  rolePasses?.stop();
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  sessionShares.close();
  harnessLogin.shutdown();
  availabilityLog.transition("broker", "stopped", "shutdown", {
    pid: process.pid,
    detail,
  });
  routineRunner.stop();
  trackerRunner.stop();
  roleStageController?.close();
  worktreeRetirement.stop();
  worktreeInventory.stop();
  for (const timer of ownedWorktreeRetirementTimers.values()) clearTimeout(timer);
  ownedWorktreeRetirementTimers.clear();
  hostKeepAwake?.stop();
  capabilityMatrixService.stop();
  tailscaleListenerGuard.stop();
  storageMaintenance.stop();
  meshApprovalWatch.stop();
  meshApprovalShare.stop();
  meshPeerLinks?.stop();
  memoryRadar.close();
  await nativePermissions.close().catch(() => undefined);
  await v2MeshBridge?.shutdown().catch(() => undefined);
  await v2Runtime?.shutdown().catch(() => undefined);
  await slackWorkerSupervisor?.stop();
  await observerSupervisor.stop();
  await vercelBoardService?.stop();
  roomConveneService.stop();
  fallbackRunService.stop();
  await hubCollector?.stop();
  await managedAgentsPuller?.stop();
  await codexCloudPuller?.stop();
  await otlpReceiver?.close().catch(() => {
    console.warn("[openscout-runtime] OTLP receiver shutdown failed");
  });
  await otlpTracing?.shutdown().catch(() => undefined);
  if (parentWatcher) {
    clearInterval(parentWatcher);
    parentWatcher = null;
  }
  if (routeAliasSweepTimer) {
    clearInterval(routeAliasSweepTimer);
    routeAliasSweepTimer = null;
  }
  if (agentRosterTimer) {
    clearInterval(agentRosterTimer);
    agentRosterTimer = null;
  }
  if (agentRosterDebounce) {
    clearTimeout(agentRosterDebounce);
    agentRosterDebounce = null;
  }
  await scoutbotService.stop();
  await closeOwnedStdioProcessGroups().catch((error) => {
    console.warn("[openscout-runtime] managed stdio shutdown failed:", error);
  });
  await webControl.stop();
  brokerSocketRebindGuard.stop();
  peerDelivery.stop();
  await healthResponder.stop();
  meshRendezvousPublisher?.stop();
  a2aDeliveryWorker?.stop();
  await meshBindController?.stop().catch(() => undefined);
  irohBridgeService?.stop();
  controlStreams.closeAll();
  trpcHandler.broadcastReconnectNotification();
  await walCheckpointer.stop();
  sharedControlPlaneStore?.close();
  await Promise.all([closeServer(socketServer), closeServer(server)]);
  spineBridge.close();
  await unlink(brokerSocketPath).catch(() => undefined);
  await unlink(resolveOpenScoutSupportPaths().hostInfoPath).catch(() => undefined);
  process.exit(exitCode);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    shutdownBroker(0, `received ${signal}`).catch((error) => {
      console.error("[openscout-runtime] shutdown failed:", error);
      process.exit(1);
    });
  });
}

if (Number.isFinite(parentPid) && parentPid > 0 && parentPid !== process.pid) {
  parentWatcher = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      console.log(`[openscout-runtime] parent ${parentPid} is gone, exiting broker`);
      shutdownBroker(0, `parent pid ${parentPid} exited`).catch((error) => {
        console.error("[openscout-runtime] shutdown failed:", error);
        process.exit(1);
      });
    }
  }, 2_000);
  parentWatcher.unref();
}

startBrokerCoordination();

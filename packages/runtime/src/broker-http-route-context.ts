/**
 * What every broker HTTP route handler receives: router-lifetime services, and
 * the request with the caller checks that more than one route family applies.
 */
import type { ActorIdentity, NodeDefinition } from "@openscout/protocol";
import type { brokerPrincipalAccess } from "./broker-principal-access.js";
import { createRepoDiffReadHandler } from "./broker-repo-diff-read.js";
import { createSessionMaterialsRead } from "./broker-session-materials-read.js";
import {
  createSessionBriefRead,
  createSessionRadarRead,
  type SessionBriefReadDeps,
} from "./broker-session-brief-read.js";
import { SessionAttributionStore } from "./attribution/index.js";
import { createNormalizedSessionRead, createSessionRawSliceRead } from "./broker-session-normalized-read.js";
import { createBrokerBriefRead } from "./broker-brief-read.js";
import { createBrokerRoleStageRoutes } from "./broker-role-stage-routes.js";
import {
  brokerAttributionFor,
  brokerAttributionFromMetadata,
  brokerAttributionParentForRef,
  brokerAttributionRequiresOperator,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import { BrokerRequestReceipts } from "./broker-request-receipts.js";
import { ExecuteRegistry } from "./execute-operations.js";
import { createHandoffExecuteOperations } from "./execute-handoff-operations.js";
import { createProfileExecuteOperations } from "./execute-profile-operations.js";
import { createSessionShareExecuteOperations } from "./execute-session-share-operations.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json } from "./broker-http-helpers.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import type { BrokerHttpRouterDeps } from "./broker-http-router-deps.js";
import { createRoleStageSources } from "./broker-role-stage-sources.js";

/** Built once per router: the injected dependencies and the reads derived from them. */
export function createBrokerRouteServices(deps: BrokerHttpRouterDeps) {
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
    fileStream,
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
  const executeRegistry = deps.executeRegistry ?? new ExecuteRegistry([
    ...createProfileExecuteOperations(),
    ...createSessionShareExecuteOperations(),
    ...(deps.workHandoffs ? createHandoffExecuteOperations(deps.workHandoffs) : []),
  ]);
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
    defaultMaxAgeSeconds: deps.defaultRadarMaxAgeSeconds,
    attributionStore,
    pendingPermissionsForSession: deps.permissionService
      ? (sessionId) => deps.permissionService!.listPending().filter((perm) => perm.sessionId === sessionId)
      : undefined,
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
  const roleStageRoutes = createBrokerRoleStageRoutes(createRoleStageSources(deps, readSessionRadar));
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

  return {
    deps,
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
    fileStream,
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
    requestReceipts,
    executeRegistry,
    readRepoDiff,
    readSessionMaterials,
    readSessionBrief,
    readSessionRadar,
    readNormalizedSession,
    readSessionRawSlice,
    readBrokerBrief,
    roleStageRoutes,
    currentAttributionSnapshot,
    currentNodes,
    approvePeerEnrollment,
    revokeHubPeer,
  };
}

export type BrokerRouteServices = ReturnType<typeof createBrokerRouteServices>;

/** Built once per request, after principal access resolves. */
export function createBrokerRouteContext(services: BrokerRouteServices, input: {
  request: RuntimeHttpRequestLike;
  response: RuntimeHttpResponseLike;
  url: URL;
  method: string;
  access: ReturnType<typeof brokerPrincipalAccess>;
}) {
  const { request, response, url } = input;
  const { forwardRouteAliasRequest, currentAttributionSnapshot } = services;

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
  const denyRemoteMutation = (): boolean => {
    if (request.transportContext?.transport !== "remote") return false;
    json(response, 403, { error: "forbidden", detail: "route is machine-local" });
    return true;
  };
  const forwardedNodeHeader = request.headers["x-openscout-forwarded-node-id"];
  const forwardedNodeId = Array.isArray(forwardedNodeHeader) ? forwardedNodeHeader[0] : forwardedNodeHeader;
  const personActorIds = () => brokerPersonActorIds(currentAttributionSnapshot());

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

  const mayUseControlRoute = (peer: boolean) => {
    const ctx = request.transportContext;
    if (!ctx || ctx.guest || ctx.scoped || request.headers.origin !== undefined) return false;
    return peer ? ctx.peer?.tier === "control"
      : ["unix-socket", "loopback"].includes(ctx.transport) && !ctx.peer && !forwardedNodeId;
  };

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

  return {
    ...input,
    services,
    denyRemoteMutation,
    forwardAliasIfRemote,
    forwardedNodeId,
    localCallerRefused,
    mayUseControlRoute,
    personActorIds,
    attributedActorId,
    attributedTaskReply,
    assertActorMutation,
  };
}

export type BrokerRouteContext = ReturnType<typeof createBrokerRouteContext>;

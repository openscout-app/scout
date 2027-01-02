import {
  type AgentBrokerFeed,
  type AgentEndpoint,
  type FlightRecord,
  type FlightWaitingOn,
  type InvocationRequest,
  isScoutRendezvousFailureResponse,
  SCOUT_RENDEZVOUS_MAX_WAIT_MS,
  type ScoutCapabilityMatrixSnapshot,
  type ScoutDispatchRecord,
  type ScoutFallbackRunRecord,
  type ScoutFallbackRunReport,
  type ScoutOwnedRuntimeCatalog,
  type ScoutRendezvousRequest,
  type ScoutRendezvousResponse,
} from "@openscout/protocol";
import { SpineTransportError } from "@openscout/client";
import {
  formatScoutBrokerUnreachableMessage,
  getActiveScoutBrokerService,
  maybePostJsonToActiveScoutBrokerService,
  maybeReadJsonFromActiveScoutBrokerService,
  requestScoutBrokerJson,
  requestScoutBrokerJsonWithTrace,
  type ScoutBrokerBuildIdentity,
  type ScoutBrokerChildServiceSnapshots,
  type ScoutBrokerHealthPayload,
  type ScoutBrokerJsonRequestTrace,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";

import { scoutBrokerInvocationPath, scoutBrokerPaths } from "./paths.ts";
import {
  createCliSpineClient,
  loadSpineAgentHistory,
  loadSpineLiveSessionContext,
  loadSpineScopedContext,
  loadSpineTargetedWorkSnapshot,
} from "./spine-client.ts";
import { resolveScoutBrokerUrl } from "./url.ts";
import {
  type ScoutBrokerNodeRecord,
  type ScoutBrokerSnapshot,
} from "@openscout/runtime/client";
export {
  type ScoutBrokerActorRecord,
  type ScoutBrokerAgentRecord,
  type ScoutBrokerCollaborationRecord,
  type ScoutBrokerConversationBindingRecord,
  type ScoutBrokerConversationRecord,
  type ScoutBrokerEndpointRecord,
  type ScoutBrokerFlightRecord,
  type ScoutBrokerMessageRecord,
  type ScoutBrokerNodeRecord,
  type ScoutBrokerReadCursorRecord,
  type ScoutBrokerSnapshot,
} from "@openscout/runtime/client";
export type ScoutBrokerInvocationRecord = InvocationRequest;
export type ScoutAgentBrokerFeed = AgentBrokerFeed;
export type ScoutCapabilitySnapshot = ScoutCapabilityMatrixSnapshot;

export type ScoutFlightRecord = {
  id: string;
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  state: string;
  summary?: string;
  output?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  labels?: string[];
  waitingOn?: FlightWaitingOn;
  metadata?: Record<string, unknown>;
};

export type ScoutInvocationSnapshot = {
  invocationId: string;
  invocation: ScoutBrokerInvocationRecord | null;
  flight: ScoutFlightRecord | null;
  deliveries: unknown[];
  dispatches: ScoutDispatchRecord[];
};

export type ScoutBrokerHealthState = {
  baseUrl: string;
  reachable: boolean;
  ok: boolean;
  checkedAt: number;
  transport: ScoutBrokerJsonRequestTrace["transport"] | "in_process" | null;
  socketPath: string | null;
  socketFallbackError: string | null;
  nodeId: string | null;
  meshId: string | null;
  build: ScoutBrokerBuildIdentity | null;
  services: ScoutBrokerChildServiceSnapshots | null;
  counts: {
    nodes: number;
    actors: number;
    agents: number;
    agentRecords?: number;
    rawAgentRecords?: number;
    configuredAgents?: number;
    scoutManagedAgents?: number;
    currentAgentRegistrations?: number;
    localAgentRegistrations?: number;
    remoteAgentRegistrations?: number;
    staleAgentRegistrations?: number;
    retiredAgentRegistrations?: number;
    oneTimeAgentCards?: number;
    persistentAgentCards?: number;
    conversations: number;
    messages: number;
    flights: number;
    collaborationRecords: number;
  } | null;
  error: string | null;
};

export type ScoutBrokerHomeAgentRecord = {
  id: string;
  title: string;
  role: string | null;
  summary: string | null;
  projectRoot: string | null;
  state: "offline" | "available" | "working";
  reachable: boolean;
  statusLabel: string;
  statusDetail: string | null;
  activeTask: string | null;
  lastSeenAt: number | null;
};

export type ScoutBrokerHomeActivityRecord = {
  id: string;
  kind: "message" | "system";
  actorId: string;
  actorName: string;
  title: string;
  detail: string | null;
  conversationId: string | null;
  channel: string | null;
  timestamp: number;
  harness: string | null;
};

export type ScoutBrokerHomePayload = {
  updatedAt: number;
  agents: ScoutBrokerHomeAgentRecord[];
  activity: ScoutBrokerHomeActivityRecord[];
  activitySource: "sqlite_projection" | "runtime_snapshot";
  activityState: "ready" | "warming" | "degraded" | "disabled";
};

export type ScoutBrokerContext = {
  baseUrl: string;
  node: ScoutBrokerNodeRecord;
  snapshot: ScoutBrokerSnapshot;
};

export type ScoutBrokerReadFailureReason =
  | "health_failed"
  | "node_read_failed"
  | "snapshot_read_failed";

export type ScoutBrokerContextResult =
  | { ok: true; context: ScoutBrokerContext }
  | { ok: false; reason: ScoutBrokerReadFailureReason; detail: string };

export type ScoutBrokerSnapshotResult =
  | { ok: true; snapshot: ScoutBrokerSnapshot }
  | { ok: false; reason: "snapshot_read_failed"; detail: string };

export type ScoutBrokerTargetedWorkSnapshotResult =
  | { ok: true; found: boolean; snapshot: ScoutBrokerSnapshot }
  | { ok: false; reason: "snapshot_read_failed"; detail: string };

export type ScoutRuntimeCatalogSnapshot = {
  schemaVersion: "openscout.runtime-catalog-snapshot.v1";
  catalog: ScoutOwnedRuntimeCatalog;
  source: "remote" | "persisted" | "bundled";
  checkedAt: number;
  nextCheckAt: number;
  url: string;
  warnings: string[];
};

export type BrokerPostJsonOptions<T> = {
  acceptErrorJson?: (value: unknown) => value is T;
  signal?: AbortSignal;
  headers?: Record<string, string>;
};

function scoutBrokerReadErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function brokerReadJson<T>(
  baseUrl: string,
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const direct = await maybeReadJsonFromActiveScoutBrokerService<T>(
    baseUrl,
    path,
  );
  if (direct.handled) {
    return direct.value;
  }

  return requestScoutBrokerJson<T>(baseUrl, path, {
    signal,
    socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
  });
}

export async function brokerPostJson<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  options: BrokerPostJsonOptions<T> = {},
): Promise<T> {
  const direct = await maybePostJsonToActiveScoutBrokerService<T>(
    baseUrl,
    path,
    body,
    { signal: options.signal },
  );
  if (direct.handled) {
    return direct.value;
  }

  return requestScoutBrokerJson<T>(baseUrl, path, {
    method: "POST",
    body,
    ...(options.headers ? { headers: options.headers } : {}),
    acceptErrorJson: options.acceptErrorJson,
    signal: options.signal,
    socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
  });
}

/** Records a finished direct fallback run; the runtime returns the same record for a repeat. */
export async function reportFallbackRun(
  baseUrl: string,
  run: ScoutFallbackRunReport,
): Promise<ScoutFallbackRunRecord> {
  return brokerPostJson<ScoutFallbackRunRecord>(
    baseUrl,
    scoutBrokerPaths.v1.fallbackRuns,
    run,
    { signal: AbortSignal.timeout(5_000) },
  );
}

export async function readScoutBrokerHealth(
  baseUrl = resolveScoutBrokerUrl(),
  options: { signal?: AbortSignal } = {},
): Promise<ScoutBrokerHealthState> {
  const checkedAt = Date.now();
  try {
    options.signal?.throwIfAborted();
    const direct = await maybeReadJsonFromActiveScoutBrokerService<ScoutBrokerHealthPayload>(
      baseUrl,
      scoutBrokerPaths.health,
    );
    const healthResult = direct.handled
      ? {
          health: direct.value,
          transport: "in_process" as const,
          socketPath: null,
          socketFallbackError: null,
        }
      : await (async () => {
          const result = await requestScoutBrokerJsonWithTrace<ScoutBrokerHealthPayload>(baseUrl, scoutBrokerPaths.health, {
            socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
            ...(options.signal ? { signal: options.signal } : {}),
          });
          return {
            health: result.value,
            transport: result.trace.transport,
            socketPath: result.trace.socketPath ?? null,
            socketFallbackError: result.trace.socketFallbackError ?? null,
          };
        })();
    const health = healthResult.health;

    return {
      baseUrl,
      reachable: true,
      ok: Boolean(health.ok),
      checkedAt,
      transport: healthResult.transport,
      socketPath: healthResult.socketPath,
      socketFallbackError: healthResult.socketFallbackError,
      nodeId: health.nodeId ?? null,
      meshId: health.meshId ?? null,
      build: health.build ?? null,
      services: health.services ?? null,
      counts: health.counts
        ? {
            nodes: health.counts.nodes ?? 0,
            actors: health.counts.actors ?? 0,
            agents: health.counts.agents ?? 0,
            agentRecords: health.counts.agentRecords,
            rawAgentRecords: health.counts.rawAgentRecords,
            configuredAgents: health.counts.configuredAgents,
            scoutManagedAgents: health.counts.scoutManagedAgents,
            currentAgentRegistrations: health.counts.currentAgentRegistrations,
            localAgentRegistrations: health.counts.localAgentRegistrations,
            remoteAgentRegistrations: health.counts.remoteAgentRegistrations,
            staleAgentRegistrations: health.counts.staleAgentRegistrations,
            retiredAgentRegistrations: health.counts.retiredAgentRegistrations,
            oneTimeAgentCards: health.counts.oneTimeAgentCards,
            persistentAgentCards: health.counts.persistentAgentCards,
            conversations: health.counts.conversations ?? 0,
            messages: health.counts.messages ?? 0,
            flights: health.counts.flights ?? 0,
            collaborationRecords: health.counts.collaborationRecords ?? 0,
          }
        : null,
      error: null,
    };
  } catch (error) {
    return {
      baseUrl,
      reachable: false,
      ok: false,
      checkedAt,
      transport: null,
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
      socketFallbackError: null,
      nodeId: null,
      meshId: null,
      build: null,
      services: null,
      counts: null,
      error: error instanceof Error ? error.message : null,
    };
  }
}

export async function readScoutBrokerHome(
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutBrokerHomePayload | null> {
  try {
    return await brokerReadJson<ScoutBrokerHomePayload>(
      baseUrl,
      scoutBrokerPaths.v1.home,
    );
  } catch {
    return null;
  }
}

export async function readScoutBrokerNode(
  baseUrl = resolveScoutBrokerUrl(),
  options: { signal?: AbortSignal } = {},
): Promise<ScoutBrokerNodeRecord | null> {
  try {
    const node = await brokerReadJson<ScoutBrokerNodeRecord>(baseUrl, scoutBrokerPaths.v1.node, options.signal);
    return typeof node?.id === "string" && node.id.trim().length > 0 ? node : null;
  } catch {
    return null;
  }
}

export async function requireScoutBrokerNode(
  baseUrl = resolveScoutBrokerUrl(),
  options: { signal?: AbortSignal } = {},
): Promise<{ baseUrl: string; node: ScoutBrokerNodeRecord }> {
  const node = await readScoutBrokerNode(baseUrl, options);
  if (!node) {
    throw new Error(formatScoutBrokerUnreachableMessage(baseUrl));
  }
  return { baseUrl, node };
}

export async function loadScoutBrokerContextResult(
  baseUrl = resolveScoutBrokerUrl(),
  options: { scope?: "directory" | "agents" | "conversations" | "identity"; signal?: AbortSignal } = {},
): Promise<ScoutBrokerContextResult> {
  try {
    const activeService = getActiveScoutBrokerService(baseUrl);
    if (activeService) {
      const node = await activeService.readNode();
      const snapshot = await activeService.readSnapshot({ scope: options.scope === "directory" ? undefined : options.scope });
      if (node?.id) {
        return {
          ok: true,
          context: {
            baseUrl,
            node: node as ScoutBrokerNodeRecord,
            snapshot: snapshot as ScoutBrokerSnapshot,
          },
        };
      }
    }
    const client = createCliSpineClient(baseUrl);
    const spineContext = await loadSpineScopedContext(client, options.scope, {
      baseUrl,
      signal: options.signal,
    });
    return {
      ok: true,
      context: {
        baseUrl,
        node: spineContext.node,
        snapshot: spineContext.snapshot,
      },
    };
  } catch (error) {
    if (
      error instanceof SpineTransportError
      && error.status === undefined
      && error.retryable
      && !error.aborted
    ) {
      return {
        ok: false,
        reason: "health_failed",
        detail: scoutBrokerReadErrorDetail(error),
      };
    }
    return {
      ok: false,
      reason: "snapshot_read_failed",
      detail: scoutBrokerReadErrorDetail(error),
    };
  }
}

export async function loadScoutBrokerContext(
  baseUrl = resolveScoutBrokerUrl(),
  options: { signal?: AbortSignal } = {},
): Promise<ScoutBrokerContext | null> {
  const result = await loadScoutBrokerContextResult(baseUrl, options);
  return result.ok ? result.context : null;
}

/** Above this many messages the paged history read cannot finish in a command's budget. */
const MAX_PAGED_AGENT_HISTORY_MESSAGES = 10_000;

/** Messages and asks for a directory, or null when they cannot be read in time. */
export async function loadScoutAgentHistory(
  baseUrl: string,
  signal: AbortSignal,
): Promise<Pick<ScoutBrokerSnapshot, "messages" | "invocations"> | null> {
  try {
    const { counts } = await readScoutBrokerHealth(baseUrl, { signal });
    if (counts && counts.messages > MAX_PAGED_AGENT_HISTORY_MESSAGES) return null;
    return await loadSpineAgentHistory(createCliSpineClient(baseUrl), { signal });
  } catch {
    return null;
  }
}

/**
 * Node, endpoints and unfinished flights only. Direct session input runs in
 * the shared MCP process, so it reads only head, endpoints, and active flights
 * from Spine.
 */
export async function loadScoutLiveSessionContext(
  baseUrl = resolveScoutBrokerUrl(),
): Promise<{ nodeId: string; endpoints: Record<string, AgentEndpoint>; flights: Record<string, FlightRecord> } | null> {
  try {
    const client = createCliSpineClient(baseUrl);
    return await loadSpineLiveSessionContext(client);
  } catch {
    return null;
  }
}

export async function requireScoutBrokerContext(
  baseUrl = resolveScoutBrokerUrl(),
  options: { signal?: AbortSignal } = {},
): Promise<ScoutBrokerContext> {
  const context = await loadScoutBrokerContext(baseUrl, options);
  if (!context) {
    throw new Error(formatScoutBrokerUnreachableMessage(baseUrl));
  }
  return context;
}

export async function readScoutBrokerTargetedWorkSnapshotResult(
  ref: string,
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutBrokerTargetedWorkSnapshotResult> {
  try {
    const activeService = getActiveScoutBrokerService(baseUrl);
    if (activeService?.readSnapshot) {
      return { ok: true, found: true, snapshot: await activeService.readSnapshot() as ScoutBrokerSnapshot };
    }
    const client = createCliSpineClient(baseUrl);
    const targeted = await loadSpineTargetedWorkSnapshot(client, ref);
    return {
      ok: true,
      found: targeted.found,
      snapshot: targeted.snapshot,
    };
  } catch (error) {
    return {
      ok: false,
      reason: "snapshot_read_failed",
      detail: scoutBrokerReadErrorDetail(error),
    };
  }
}

export async function readScoutBrokerSnapshotResult(
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutBrokerSnapshotResult> {
  try {
    const activeService = getActiveScoutBrokerService(baseUrl);
    if (activeService?.readSnapshot) {
      return { ok: true, snapshot: await activeService.readSnapshot() as ScoutBrokerSnapshot };
    }
    const client = createCliSpineClient(baseUrl);
    const spineContext = await loadSpineScopedContext(client, undefined, { baseUrl });
    return {
      ok: true,
      snapshot: spineContext.snapshot,
    };
  } catch (error) {
    return {
      ok: false,
      reason: "snapshot_read_failed",
      detail: scoutBrokerReadErrorDetail(error),
    };
  }
}

export async function readScoutBrokerSnapshot(
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutBrokerSnapshot | null> {
  const result = await readScoutBrokerSnapshotResult(baseUrl);
  return result.ok ? result.snapshot : null;
}

export async function readScoutCapabilityMatrix(
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutCapabilitySnapshot | null> {
  try {
    return await brokerReadJson<ScoutCapabilitySnapshot>(
      baseUrl,
      scoutBrokerPaths.v1.capabilities,
    );
  } catch {
    return null;
  }
}

export async function readScoutRuntimeCatalog(
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutRuntimeCatalogSnapshot | null> {
  try {
    return await brokerReadJson<ScoutRuntimeCatalogSnapshot>(
      baseUrl,
      scoutBrokerPaths.v1.runtimeCatalog,
    );
  } catch {
    return null;
  }
}

export async function loadScoutInvocationSnapshot(
  baseUrl: string,
  invocationId: string,
  signal?: AbortSignal,
): Promise<ScoutInvocationSnapshot | null> {
  const snapshot = await brokerReadJson<ScoutInvocationSnapshot>(
    baseUrl,
    scoutBrokerInvocationPath(invocationId),
    signal,
  );
  if (!snapshot.invocation && !snapshot.flight) {
    return null;
  }
  return snapshot;
}

export async function matchScoutRendezvous(
  request: ScoutRendezvousRequest,
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutRendezvousResponse> {
  const requestedWaitMs = request.action === "join"
    ? request.waitMs ?? SCOUT_RENDEZVOUS_MAX_WAIT_MS
    : 0;
  const requestTimeoutMs = Math.max(30_000, requestedWaitMs + 5_000);
  return brokerPostJson<ScoutRendezvousResponse>(
    baseUrl,
    scoutBrokerPaths.v1.rendezvousMatch,
    request,
    {
      signal: AbortSignal.timeout(requestTimeoutMs),
      acceptErrorJson: (value): value is ScoutRendezvousResponse =>
        Boolean(
          value
          && typeof value === "object"
          && isScoutRendezvousFailureResponse(value as ScoutRendezvousResponse),
        ),
    },
  );
}

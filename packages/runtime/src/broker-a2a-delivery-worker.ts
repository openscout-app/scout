import {
  A2A_BROKER_DEFAULT_LEASE_SECONDS,
  A2A_BROKER_LEASE_PATH,
  a2aBrokerTaskHeartbeatPath,
  a2aBrokerTaskResultPath,
  a2aTaskStateFromFlightState,
  isA2ATerminalTaskState,
  isEdgeRoutableScope,
  isValidWorkloadId,
  type A2ABrokerHeartbeatResponse,
  type A2ABrokerLeaseRequest,
  type A2ABrokerLeaseResponse,
  type A2ABrokerLeasedTask,
  type A2ABrokerResultState,
  type A2ABrokerTaskResultRequest,
  type A2ATask,
  type AgentExposureScope,
  type FlightRecord,
  type HostAction,
  type HostResource,
  type PrincipalAgent,
  type PrincipalPerson,
} from "@openscout/protocol";

import type { LocalA2AExposureRecord } from "./a2a-exposure-store.js";
import type { BrokerA2ARemoteCallContext, BrokerA2AService } from "./broker-a2a-service.js";
import { isMeshBridgeCredentialAudience } from "./mesh-bridge-config.js";
import type { MeshBridgeCredential } from "./mesh-bridge-credential.js";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_FLIGHT_POLL_MS = 250;
const DEFAULT_MAX_TASK_WAIT_MS = 10 * 60_000;

const SCOPE_RANK: Record<AgentExposureScope, number> = {
  machine: 0,
  owner: 1,
  team: 2,
  global: 3,
};

export interface BrokerA2ADeliveryWorkerOptions {
  nodeId: string;
  brokerUrl: string;
  /** Optional explicit control-plane origin; defaults to the host bridge credential's relayOrigin. */
  controlOrigin?: string;
  hostCredential: () => Promise<MeshBridgeCredential | null>;
  listEdgeExposures: () => LocalA2AExposureRecord[];
  a2aService: Pick<BrokerA2AService, "handleJsonRpc">;
  getFlight: (flightId: string) => FlightRecord | undefined;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  flightPollMs?: number;
  maxTaskWaitMs?: number;
  leaseSeconds?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface BrokerA2ADeliveryWorker {
  pollOnce(): Promise<{ leased: number; completed: number; rejected: number }>;
  start(): void;
  stop(): void;
  activeTaskCount(): number;
}

function extractTaskText(task: A2ATask): string | undefined {
  const artifactText = task.artifacts
    ?.flatMap((artifact) => artifact.parts ?? [])
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  if (artifactText) return artifactText;
  const statusText = task.status.message?.parts
    ?.map((part) => ("text" in part && typeof part.text === "string" ? part.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  return statusText || undefined;
}

function toBrokerResultState(state: string): A2ABrokerResultState {
  switch (state) {
    case "TASK_STATE_COMPLETED":
      return "TASK_STATE_COMPLETED";
    case "TASK_STATE_CANCELED":
      return "TASK_STATE_CANCELED";
    case "TASK_STATE_REJECTED":
      return "TASK_STATE_REJECTED";
    case "TASK_STATE_INPUT_REQUIRED":
      return "TASK_STATE_INPUT_REQUIRED";
    default:
      return "TASK_STATE_FAILED";
  }
}

function buildVerifiedRemoteContext(task: A2ABrokerLeasedTask): BrokerA2ARemoteCallContext {
  const callerId = task.callerPrincipalId.trim();
  const actions: readonly HostAction[] = ["discover", "request", "read-own"];
  const owner: PrincipalPerson = {
    kind: "person",
    id: `issuer:${task.issuer}`,
    hostRole: "member",
  };
  const principal: PrincipalAgent = {
    kind: "agent",
    id: callerId,
    owner,
    grant: {
      actions,
      autonomous: true,
    },
  };
  const hostResource: HostResource = {
    kind: "host",
    id: task.workloadId,
    grants: {
      [owner.id]: actions,
      [callerId]: actions,
    },
  };
  return {
    kind: "remote",
    inboundScope: task.scope,
    callerPrincipalId: callerId,
    verifiedWorkloadId: task.workloadId,
    ...(task.teamId ? { verifiedTeamId: task.teamId } : {}),
    principal,
    hostResource,
    edgeTaskId: task.taskId,
  };
}

/**
 * Authenticated outbound edge-to-broker delivery worker.
 *
 * Pulls queued A2A tasks for locally exposed `workloadId`s over HTTPS using
 * the host's approved `osbr_` bridge credential, re-validates local exposure
 * and execution posture fail-closed, executes via `BrokerA2AService`, syncs
 * cancellation on heartbeats, and writes terminal results back to the edge.
 */
export function createBrokerA2ADeliveryWorker(
  options: BrokerA2ADeliveryWorkerOptions,
): BrokerA2ADeliveryWorker {
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const heartbeatIntervalMs = Math.max(5_000, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  const flightPollMs = Math.max(25, options.flightPollMs ?? DEFAULT_FLIGHT_POLL_MS);
  const maxTaskWaitMs = Math.max(5_000, options.maxTaskWaitMs ?? DEFAULT_MAX_TASK_WAIT_MS);
  const leaseSeconds = Math.max(15, Math.min(300, options.leaseSeconds ?? A2A_BROKER_DEFAULT_LEASE_SECONDS));

  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  let stopped = false;
  const activeTasks = new Map<string, Promise<void>>();

  async function resolveControlEndpoint(): Promise<{ origin: string; token: string } | null> {
    const credential = await options.hostCredential();
    if (!credential?.token?.trim()) return null;
    const origin = (options.controlOrigin?.trim() || credential.relayOrigin).replace(/\/+$/, "");
    try {
      const allowed = isMeshBridgeCredentialAudience(new URL(credential.relayOrigin), new URL(origin));
      if (!allowed) {
        options.warn?.(
          `[openscout-runtime] A2A delivery skipped: control origin '${origin}' is outside host bridge credential audience.`,
        );
        return null;
      }
    } catch {
      return null;
    }
    return { origin, token: credential.token };
  }

  async function postControlJson<TResponse>(
    endpoint: { origin: string; token: string },
    path: string,
    payload: unknown,
  ): Promise<{ status: number; body: TResponse | null }> {
    const response = await fetchImpl(`${endpoint.origin}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    let parsed: TResponse | null = null;
    try {
      parsed = (await response.json()) as TResponse;
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed };
  }

  async function writeResult(
    endpoint: { origin: string; token: string },
    taskId: string,
    payload: A2ABrokerTaskResultRequest,
  ): Promise<void> {
    const res = await postControlJson(endpoint, a2aBrokerTaskResultPath(taskId), payload);
    if (res.status < 200 || res.status >= 300) {
      options.warn?.(
        `[openscout-runtime] A2A result writeback for ${taskId} returned HTTP ${res.status}`,
      );
    }
  }

  async function processLeasedTask(
    endpoint: { origin: string; token: string },
    task: A2ABrokerLeasedTask,
    exposuresByWorkload: Map<string, LocalA2AExposureRecord>,
  ): Promise<"completed" | "rejected"> {
    const localRecord = exposuresByWorkload.get(task.workloadId);
    if (!localRecord || !isEdgeRoutableScope(localRecord.policy.scope)) {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_REJECTED",
        errorMessage: "Target workload is not exposed on this broker.",
      });
      return "rejected";
    }
    if (!isValidWorkloadId(task.workloadId) || !task.callerPrincipalId?.trim()) {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_REJECTED",
        errorMessage: "Leased task failed local provenance verification.",
      });
      return "rejected";
    }
    if (SCOPE_RANK[task.scope] > SCOPE_RANK[localRecord.policy.scope]) {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_REJECTED",
        errorMessage: "Leased task scope exceeds local exposure policy.",
      });
      return "rejected";
    }
    if (task.posture !== localRecord.policy.posture) {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_REJECTED",
        errorMessage: "Leased task posture does not match local exposure policy.",
      });
      return "rejected";
    }
    if (localRecord.policy.scope === "team" && task.teamId !== localRecord.policy.teamId) {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_REJECTED",
        errorMessage: "Leased task team binding does not match local exposure policy.",
      });
      return "rejected";
    }

    const remoteContext = buildVerifiedRemoteContext(task);
    const sendResponse = await options.a2aService.handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: task.taskId,
        method: "SendMessage",
        params: {
          message: {
            role: "ROLE_USER",
            messageId: task.messageId,
            contextId: task.contextId,
            parts: [{ text: task.text }],
          },
          configuration: { blocking: false },
        },
      },
      options.brokerUrl,
      localRecord.agentId,
      remoteContext,
    );

    if (sendResponse.error) {
      const rejected = sendResponse.error.code === -32005 || sendResponse.error.code === -32001;
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: rejected ? "TASK_STATE_REJECTED" : "TASK_STATE_FAILED",
        errorMessage: sendResponse.error.message,
      });
      return "rejected";
    }

    const acceptedTask = (sendResponse.result as { task?: A2ATask } | undefined)?.task;
    const flightId = acceptedTask?.id;
    if (!flightId) {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_FAILED",
        errorMessage: "Local broker did not return a flight identifier.",
      });
      return "rejected";
    }

    const deadline = now() + maxTaskWaitMs;
    let lastHeartbeatAt = now();
    let latestTask: A2ATask = acceptedTask;

    while (!stopped && now() < deadline) {
      const flight = options.getFlight(flightId);
      const flightState = flight ? a2aTaskStateFromFlightState(flight.state) : latestTask.status.state;
      if (isA2ATerminalTaskState(flightState) || flightState === "TASK_STATE_INPUT_REQUIRED") {
        // Fetch canonical A2A projection for the settled flight.
        const getResponse = await options.a2aService.handleJsonRpc(
          { jsonrpc: "2.0", id: `${task.taskId}:get`, method: "GetTask", params: { id: flightId } },
          options.brokerUrl,
          localRecord.agentId,
          remoteContext,
        );
        if ("result" in getResponse && getResponse.result) {
          latestTask = getResponse.result as A2ATask;
        }
        const outputText = extractTaskText(latestTask) ?? flight?.summary ?? undefined;
        await writeResult(endpoint, task.taskId, {
          leaseToken: task.leaseToken,
          state: toBrokerResultState(flightState),
          ...(outputText ? { outputText } : {}),
          ...(flight?.summary ? { summary: flight.summary } : {}),
          ...(flight?.error ? { errorMessage: flight.error } : {}),
          brokerFlightId: flightId,
        });
        return "completed";
      }

      if (now() - lastHeartbeatAt >= heartbeatIntervalMs) {
        lastHeartbeatAt = now();
        const hb = await postControlJson<A2ABrokerHeartbeatResponse>(
          endpoint,
          a2aBrokerTaskHeartbeatPath(task.taskId),
          { leaseToken: task.leaseToken, leaseSeconds },
        );
        if (hb.body?.cancelRequested) {
          const cancelRes = await options.a2aService.handleJsonRpc(
            { jsonrpc: "2.0", id: `${task.taskId}:cancel`, method: "CancelTask", params: { id: flightId } },
            options.brokerUrl,
            localRecord.agentId,
            remoteContext,
          );
          if ("result" in cancelRes) {
            await writeResult(endpoint, task.taskId, {
              leaseToken: task.leaseToken,
              state: "TASK_STATE_CANCELED",
              summary: "Task canceled at caller request.",
              brokerFlightId: flightId,
            });
            return "completed";
          }
        }
      }

      await sleep(flightPollMs);
    }

    await writeResult(endpoint, task.taskId, {
      leaseToken: task.leaseToken,
      state: "TASK_STATE_FAILED",
      errorMessage: "Local broker delivery timed out waiting for flight settlement.",
      brokerFlightId: flightId,
    });
    return "rejected";
  }

  async function pollOnce(): Promise<{ leased: number; completed: number; rejected: number }> {
    const exposures = options.listEdgeExposures().filter((record) => isEdgeRoutableScope(record.policy.scope));
    if (exposures.length === 0) {
      return { leased: 0, completed: 0, rejected: 0 };
    }
    const endpoint = await resolveControlEndpoint();
    if (!endpoint) {
      return { leased: 0, completed: 0, rejected: 0 };
    }

    const exposuresByWorkload = new Map<string, LocalA2AExposureRecord>();
    for (const record of exposures) {
      exposuresByWorkload.set(record.policy.workloadId, record);
    }

    const leasePayload: A2ABrokerLeaseRequest = {
      workloadIds: [...exposuresByWorkload.keys()],
      brokerNodeId: options.nodeId,
      limit: 10,
      leaseSeconds,
    };

    const response = await postControlJson<A2ABrokerLeaseResponse>(endpoint, A2A_BROKER_LEASE_PATH, leasePayload);
    if (response.status !== 200 || !response.body || !Array.isArray(response.body.tasks)) {
      return { leased: 0, completed: 0, rejected: 0 };
    }

    let leased = 0;
    let completed = 0;
    let rejected = 0;
    const tasksToRun: Promise<void>[] = [];

    for (const task of response.body.tasks) {
      if (activeTasks.has(task.taskId)) continue;
      leased += 1;
      const run = processLeasedTask(endpoint, task, exposuresByWorkload)
        .then((outcome) => {
          if (outcome === "completed") completed += 1;
          else rejected += 1;
        })
        .catch((error) => {
          rejected += 1;
          options.warn?.(
            `[openscout-runtime] A2A delivery failed for task ${task.taskId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          activeTasks.delete(task.taskId);
        });
      activeTasks.set(task.taskId, run);
      tasksToRun.push(run);
    }

    await Promise.all(tasksToRun);
    return { leased, completed, rejected };
  }

  return {
    pollOnce,
    start() {
      if (timer) return;
      stopped = false;
      const tick = () => {
        if (polling || stopped) return;
        polling = true;
        void pollOnce()
          .catch((error) => {
            options.warn?.(
              `[openscout-runtime] A2A delivery poll error: ${error instanceof Error ? error.message : String(error)}`,
            );
          })
          .finally(() => {
            polling = false;
          });
      };
      timer = setInterval(tick, pollIntervalMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    activeTaskCount() {
      return activeTasks.size;
    },
  };
}

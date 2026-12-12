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
import { A2AApprovalMismatchError, type BrokerA2AApprovalStore } from "./broker-a2a-approvals.js";
import type { BrokerA2ARemoteCallContext, BrokerA2AService } from "./broker-a2a-service.js";
import { isMeshBridgeCredentialAudience } from "./mesh-bridge-config.js";
import type { MeshBridgeCredential } from "./mesh-bridge-credential.js";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_FLIGHT_POLL_MS = 250;
const DEFAULT_MAX_TASK_WAIT_MS = 10 * 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_WORKLOADS_PER_LEASE_REQUEST = 50;
const DEFAULT_MAX_CONCURRENT_TASKS = 16;
const RESULT_WRITE_MAX_ATTEMPTS = 3;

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
  /** Durable lookup of a prior local flight matching edgeTaskId + workloadId + callerPrincipalId (prevents duplicate execution on lease reclaim). */
  findFlightByEdgeTaskId?: (
    edgeTaskId: string,
    workloadId: string,
    callerPrincipalId: string,
  ) => FlightRecord | undefined;
  /** Optional durable operator approval store for `approve-on-effect` remote A2A tasks. */
  approvalStore?: BrokerA2AApprovalStore;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  flightPollMs?: number;
  maxTaskWaitMs?: number;
  httpTimeoutMs?: number;
  leaseSeconds?: number;
  maxConcurrentTasks?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface BrokerA2ADeliveryWorker {
  pollOnce(options?: { waitForTasks?: boolean }): Promise<{ leased: number; completed: number; rejected: number }>;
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

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Authenticated outbound edge-to-broker delivery worker.
 *
 * Pulls queued A2A tasks for locally exposed `workloadId`s over HTTPS using
 * the host's approved `osbr_` bridge credential (no redirects, bounded
 * timeouts, <= 50 workloads per batch), re-validates local exposure, issuer,
 * subject, and posture policies fail-closed, deduplicates via durable flights,
 * aborts cleanly on lost leases, syncs confirmed cancellations, and retries
 * terminal result writeback.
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
  const httpTimeoutMs = Math.max(1_000, options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const leaseSeconds = Math.max(15, Math.min(300, options.leaseSeconds ?? A2A_BROKER_DEFAULT_LEASE_SECONDS));

  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  let stopped = false;
  const activeTasks = new Map<string, Promise<void>>();

  async function resolveControlEndpoint(): Promise<{ origin: string; token: string } | null> {
    const credential = await options.hostCredential();
    if (!credential?.token?.trim()) return null;
    const rawOrigin = options.controlOrigin?.trim() || credential.relayOrigin;
    let parsedOrigin: URL;
    let parsedRelay: URL;
    try {
      parsedOrigin = new URL(rawOrigin);
      parsedRelay = new URL(credential.relayOrigin);
      if (parsedOrigin.pathname !== "/" && parsedOrigin.pathname !== "") {
        return null;
      }
      if (!isMeshBridgeCredentialAudience(parsedRelay, parsedOrigin)) {
        options.warn?.(
          `[openscout-runtime] A2A delivery skipped: control origin '${parsedOrigin.origin}' is outside host bridge credential audience.`,
        );
        return null;
      }
    } catch {
      return null;
    }
    return { origin: parsedOrigin.origin, token: credential.token };
  }

  async function postControlJson<TResponse>(
    endpoint: { origin: string; token: string },
    path: string,
    payload: unknown,
  ): Promise<{ status: number; body: TResponse | null }> {
    const response = await fetchImpl(`${endpoint.origin}${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(httpTimeoutMs),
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
  ): Promise<boolean> {
    for (let attempt = 1; attempt <= RESULT_WRITE_MAX_ATTEMPTS; attempt += 1) {
      try {
        const res = await postControlJson(endpoint, a2aBrokerTaskResultPath(taskId), payload);
        if (res.status >= 200 && res.status < 300) {
          return true;
        }
        // 404/409/400 are terminal lease/validation failures; do not retry.
        if (res.status >= 400 && res.status < 500) {
          options.warn?.(
            `[openscout-runtime] A2A result writeback for ${taskId} rejected with HTTP ${res.status}`,
          );
          return false;
        }
        options.warn?.(
          `[openscout-runtime] A2A result writeback for ${taskId} returned HTTP ${res.status} (attempt ${attempt}/${RESULT_WRITE_MAX_ATTEMPTS})`,
        );
      } catch (error) {
        options.warn?.(
          `[openscout-runtime] A2A result writeback error for ${taskId} (attempt ${attempt}/${RESULT_WRITE_MAX_ATTEMPTS}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (attempt < RESULT_WRITE_MAX_ATTEMPTS) {
        await sleep(250 * attempt);
      }
    }
    return false;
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
    // H6: Re-check local allowedIssuers & allowedSubjects restrictions fail-closed
    // (explicit empty array [] means deny-all, matching the edge evaluator).
    if (Array.isArray(localRecord.policy.allowedIssuers)) {
      if (!task.issuer || !localRecord.policy.allowedIssuers.includes(task.issuer)) {
        await writeResult(endpoint, task.taskId, {
          leaseToken: task.leaseToken,
          state: "TASK_STATE_REJECTED",
          errorMessage: "Caller issuer is not permitted by local exposure policy.",
        });
        return "rejected";
      }
    }
    if (Array.isArray(localRecord.policy.allowedSubjects)) {
      if (!task.subject || !localRecord.policy.allowedSubjects.includes(task.subject)) {
        await writeResult(endpoint, task.taskId, {
          leaseToken: task.leaseToken,
          state: "TASK_STATE_REJECTED",
          errorMessage: "Caller subject is not permitted by local exposure policy.",
        });
        return "rejected";
      }
    }

    const remoteContext = buildVerifiedRemoteContext(task);
    let operatorApprovalId: string | undefined;

    // H5 + H7: Deduplicate against durable broker flights scoped by edgeTaskId + workloadId + callerPrincipalId.
    // If a reclaimed task already has cancelRequested=true, never dispatch fresh work — only attempt
    // to cancel an existing local flight or report canceled if nothing was ever dispatched locally.
    let flightId: string | undefined;
    let latestTask: A2ATask | undefined;
    const existingFlight = options.findFlightByEdgeTaskId?.(
      task.taskId,
      task.workloadId,
      task.callerPrincipalId.trim(),
    );
    if (existingFlight) {
      flightId = existingFlight.id;
      if (task.cancelRequested) {
        const cancelRes = await options.a2aService.handleJsonRpc(
          { jsonrpc: "2.0", id: `${task.taskId}:reclaim-cancel`, method: "CancelTask", params: { id: flightId } },
          options.brokerUrl,
          localRecord.agentId,
          remoteContext,
        );
        const canceledTask = "result" in cancelRes ? (cancelRes.result as A2ATask | undefined) : undefined;
        if (canceledTask?.status.state === "TASK_STATE_CANCELED") {
          const ok = await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_CANCELED",
            summary: "Task canceled at caller request.",
            brokerFlightId: flightId,
          });
          return ok ? "completed" : "rejected";
        }
      }
    } else if (task.cancelRequested) {
      // Same-node reclaim found no local flight ever created for this edge task: safe to confirm canceled.
      const ok = await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_CANCELED",
        summary: "Task canceled before local dispatch.",
      });
      return ok ? "completed" : "rejected";
    } else {
      // Mandatory fail-closed pre-execution operator approval gate for `approve-on-effect`.
      if (localRecord.policy.posture === "approve-on-effect") {
        if (!options.approvalStore) {
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_REJECTED",
            errorMessage: "Posture 'approve-on-effect' requires a local operator approval store.",
          });
          return "rejected";
        }
        let approval;
        try {
          approval = options.approvalStore.enqueueOrGet({
            edgeTaskId: task.taskId,
            workloadId: task.workloadId,
            agentId: localRecord.agentId,
            callerPrincipalId: task.callerPrincipalId.trim(),
            issuer: task.issuer,
            subject: task.subject,
            scope: task.scope,
            ...(task.teamId ? { teamId: task.teamId } : {}),
            text: task.text,
            expiresAt: task.expiresAt,
          });
        } catch (error) {
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_REJECTED",
            errorMessage: error instanceof A2AApprovalMismatchError
              ? error.message
              : "Approval record validation failed.",
          });
          return "rejected";
        }
        if (approval.brokerFlightId) {
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_FAILED",
            errorMessage: "Approval was already consumed by a prior local flight that is no longer available.",
            brokerFlightId: approval.brokerFlightId,
          });
          return "rejected";
        }
        const parseValidLeaseExpiryMs = (
          hb: { status: number; body: A2ABrokerHeartbeatResponse | null },
          nowMs: number,
        ): number | null => {
          if (hb.status !== 200 || !hb.body || hb.body.ok !== true) return null;
          if (hb.body.taskId !== task.taskId) return null;
          if (hb.body.cancelRequested !== false) return null;
          if (typeof hb.body.leaseExpiresAt !== "string") return null;
          const exp = Date.parse(hb.body.leaseExpiresAt);
          if (!Number.isFinite(exp) || exp <= nowMs) return null;
          return exp;
        };
        const taskExpiryMs = Date.parse(task.expiresAt);
        const approvalDeadline = Number.isFinite(taskExpiryMs)
          ? Math.min(now() + maxTaskWaitMs, taskExpiryMs)
          : now() + maxTaskWaitMs;
        let lastApprovalHeartbeatAt = now();
        let leaseValidUntilMs = now() + leaseSeconds * 1000;
        while (!stopped && approval.status === "pending" && now() < approvalDeadline) {
          if (now() >= leaseValidUntilMs) {
            return "rejected";
          }
          if (now() - lastApprovalHeartbeatAt >= heartbeatIntervalMs) {
            lastApprovalHeartbeatAt = now();
            try {
              const hb = await postControlJson<A2ABrokerHeartbeatResponse>(
                endpoint,
                a2aBrokerTaskHeartbeatPath(task.taskId),
                { leaseToken: task.leaseToken, leaseSeconds },
              );
              if (hb.status === 404 || hb.status === 409) {
                return "rejected";
              }
              if (
                hb.status === 200
                && hb.body?.ok === true
                && hb.body.taskId === task.taskId
                && hb.body.cancelRequested === true
              ) {
                options.approvalStore.decide(approval.approvalId, "deny", {
                  decidedBy: "caller",
                  note: "Canceled by caller while awaiting operator approval.",
                });
                const ok = await writeResult(endpoint, task.taskId, {
                  leaseToken: task.leaseToken,
                  state: "TASK_STATE_CANCELED",
                  summary: "Task canceled while awaiting operator approval.",
                });
                return ok ? "completed" : "rejected";
              }
              const nextLeaseExp = parseValidLeaseExpiryMs(hb, now());
              if (nextLeaseExp !== null) {
                leaseValidUntilMs = Math.min(now() + leaseSeconds * 1000, nextLeaseExp);
              }
            } catch {
              // Transient heartbeat failure; if lease expires before recovery, loop aborts above.
            }
          }
          await sleep(flightPollMs);
          approval = options.approvalStore.get(approval.approvalId) ?? approval;
        }
        if (stopped) {
          return "rejected";
        }
        if (approval.status !== "approved") {
          const reason = approval.status === "denied"
            ? (approval.decisionNote ? `Denied by operator: ${approval.decisionNote}` : "Denied by local operator.")
            : approval.status === "expired"
            ? "Approval request expired before operator decision."
            : "Timed out waiting for local operator approval.";
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_REJECTED",
            errorMessage: reason,
          });
          return "rejected";
        }
        if (Number.isFinite(taskExpiryMs) && now() >= taskExpiryMs) {
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_REJECTED",
            errorMessage: "Task expired before approved dispatch could begin.",
          });
          return "rejected";
        }
        if (now() >= leaseValidUntilMs) {
          return "rejected";
        }
        // Revalidate lease ownership, live expiry, and caller cancellation immediately before consuming approval.
        try {
          const preDispatchHb = await postControlJson<A2ABrokerHeartbeatResponse>(
            endpoint,
            a2aBrokerTaskHeartbeatPath(task.taskId),
            { leaseToken: task.leaseToken, leaseSeconds },
          );
          if (
            preDispatchHb.status === 200
            && preDispatchHb.body?.ok === true
            && preDispatchHb.body.taskId === task.taskId
            && preDispatchHb.body.cancelRequested === true
          ) {
            const ok = await writeResult(endpoint, task.taskId, {
              leaseToken: task.leaseToken,
              state: "TASK_STATE_CANCELED",
              summary: "Task canceled before approved local dispatch.",
            });
            return ok ? "completed" : "rejected";
          }
          if (parseValidLeaseExpiryMs(preDispatchHb, now()) === null) {
            return "rejected";
          }
        } catch {
          return "rejected";
        }
        const claimed = options.approvalStore.claimForDispatch(approval.approvalId);
        if (!claimed) {
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_REJECTED",
            errorMessage: "Operator approval is expired or already consumed.",
          });
          return "rejected";
        }
        operatorApprovalId = claimed.approvalId;
        remoteContext.operatorApproved = true;
        remoteContext.approvalId = claimed.approvalId;
      }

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
      flightId = acceptedTask?.id;
      latestTask = acceptedTask;
      if (flightId && operatorApprovalId) {
        options.approvalStore?.markDispatched(operatorApprovalId, flightId);
      }
      if (!flightId) {
        await writeResult(endpoint, task.taskId, {
          leaseToken: task.leaseToken,
          state: "TASK_STATE_FAILED",
          errorMessage: "Local broker did not return a flight identifier.",
        });
        return "rejected";
      }
    }

    const deadline = now() + maxTaskWaitMs;
    let lastHeartbeatAt = now();

    while (!stopped && now() < deadline) {
      const flight = options.getFlight(flightId);
      const flightState = flight
        ? a2aTaskStateFromFlightState(flight.state)
        : (latestTask?.status.state ?? "TASK_STATE_WORKING");

      // H7: Settle ONLY on terminal states; keep heartbeating during waiting/approval (INPUT_REQUIRED).
      if (isA2ATerminalTaskState(flightState)) {
        const getResponse = await options.a2aService.handleJsonRpc(
          { jsonrpc: "2.0", id: `${task.taskId}:get`, method: "GetTask", params: { id: flightId } },
          options.brokerUrl,
          localRecord.agentId,
          remoteContext,
        );
        // H5: Never bypass GetTask read-own authorization by falling back to raw flight fields.
        if (getResponse.error || !("result" in getResponse) || !getResponse.result) {
          await writeResult(endpoint, task.taskId, {
            leaseToken: task.leaseToken,
            state: "TASK_STATE_REJECTED",
            errorMessage: "Result delivery denied by local read-own policy.",
            brokerFlightId: flightId,
          });
          return "rejected";
        }
        latestTask = getResponse.result as A2ATask;
        const outputText = extractTaskText(latestTask);
        const statusSummary = latestTask.status.message?.parts
          ?.map((part) => ("text" in part && typeof part.text === "string" ? part.text.trim() : ""))
          .filter(Boolean)
          .join("\n\n");
        const ok = await writeResult(endpoint, task.taskId, {
          leaseToken: task.leaseToken,
          state: toBrokerResultState(latestTask.status.state),
          ...(outputText ? { outputText } : {}),
          ...(statusSummary ? { summary: statusSummary } : {}),
          brokerFlightId: flightId,
        });
        return ok ? "completed" : "rejected";
      }

      if (now() - lastHeartbeatAt >= heartbeatIntervalMs) {
        lastHeartbeatAt = now();
        let hb: { status: number; body: A2ABrokerHeartbeatResponse | null };
        try {
          hb = await postControlJson<A2ABrokerHeartbeatResponse>(
            endpoint,
            a2aBrokerTaskHeartbeatPath(task.taskId),
            { leaseToken: task.leaseToken, leaseSeconds },
          );
        } catch (error) {
          options.warn?.(
            `[openscout-runtime] A2A heartbeat network error for ${task.taskId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          await sleep(flightPollMs);
          continue;
        }

        // H4: If edge rejects the lease (404/409 or !ok), stop acting as authoritative lease holder.
        if (hb.status === 404 || hb.status === 409 || (hb.status >= 400 && hb.status < 500) || (hb.status === 200 && !hb.body?.ok)) {
          options.warn?.(
            `[openscout-runtime] A2A lease lost for ${task.taskId} (HTTP ${hb.status}); detaching without stale writeback.`,
          );
          await options.a2aService.handleJsonRpc(
            { jsonrpc: "2.0", id: `${task.taskId}:abort`, method: "CancelTask", params: { id: flightId } },
            options.brokerUrl,
            localRecord.agentId,
            remoteContext,
          ).catch(() => undefined);
          return "rejected";
        }

        // H7: Confirm local cancellation actually reached TASK_STATE_CANCELED before reporting canceled.
        if (hb.body?.cancelRequested) {
          const cancelRes = await options.a2aService.handleJsonRpc(
            { jsonrpc: "2.0", id: `${task.taskId}:cancel`, method: "CancelTask", params: { id: flightId } },
            options.brokerUrl,
            localRecord.agentId,
            remoteContext,
          );
          const canceledTask = "result" in cancelRes ? (cancelRes.result as A2ATask | undefined) : undefined;
          if (canceledTask?.status.state === "TASK_STATE_CANCELED") {
            const ok = await writeResult(endpoint, task.taskId, {
              leaseToken: task.leaseToken,
              state: "TASK_STATE_CANCELED",
              summary: "Task canceled at caller request.",
              brokerFlightId: flightId,
            });
            return ok ? "completed" : "rejected";
          }
        }
      }

      await sleep(flightPollMs);
    }

    // H7: On shutdown or local wait timeout, do NOT falsely report TASK_STATE_FAILED while
    // the local flight may still be running. Attempt CancelTask; only write back if canceled.
    const cancelOnExit = await options.a2aService.handleJsonRpc(
      { jsonrpc: "2.0", id: `${task.taskId}:exit-cancel`, method: "CancelTask", params: { id: flightId } },
      options.brokerUrl,
      localRecord.agentId,
      remoteContext,
    ).catch(() => null);
    const canceledTask = cancelOnExit && "result" in cancelOnExit ? (cancelOnExit.result as A2ATask | undefined) : undefined;
    if (canceledTask?.status.state === "TASK_STATE_CANCELED") {
      await writeResult(endpoint, task.taskId, {
        leaseToken: task.leaseToken,
        state: "TASK_STATE_CANCELED",
        summary: "Local delivery stopped before execution started.",
        brokerFlightId: flightId,
      });
    }
    return "rejected";
  }

  async function pollOnce(
    pollOpts: { waitForTasks?: boolean } = {},
  ): Promise<{ leased: number; completed: number; rejected: number }> {
    const waitForTasks = pollOpts.waitForTasks ?? true;
    const maxConcurrentTasks = Math.max(1, options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS);
    if (activeTasks.size >= maxConcurrentTasks) {
      return { leased: 0, completed: 0, rejected: 0 };
    }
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

    let leased = 0;
    let completed = 0;
    let rejected = 0;
    const tasksToRun: Promise<void>[] = [];

    // Medium: Chunk workloads into batches of <= 50 to respect edge batch ceilings.
    for (const workloadBatch of chunkArray([...exposuresByWorkload.keys()], MAX_WORKLOADS_PER_LEASE_REQUEST)) {
      const remainingSlots = maxConcurrentTasks - activeTasks.size;
      if (remainingSlots <= 0) break;
      const leasePayload: A2ABrokerLeaseRequest = {
        workloadIds: workloadBatch,
        brokerNodeId: options.nodeId,
        limit: Math.min(10, remainingSlots),
        leaseSeconds,
      };
      const response = await postControlJson<A2ABrokerLeaseResponse>(endpoint, A2A_BROKER_LEASE_PATH, leasePayload);
      if (response.status !== 200 || !response.body || !Array.isArray(response.body.tasks)) {
        continue;
      }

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
    }

    if (waitForTasks) {
      await Promise.all(tasksToRun);
    }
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
        // Detached execution prevents a pending approval wait on one workload
        // from starving lease polls for all other exposed workloads.
        void pollOnce({ waitForTasks: false })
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

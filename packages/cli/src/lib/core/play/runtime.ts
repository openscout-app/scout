/**
 * The runtime calls a play needs. A play adds no route of its own: it reads
 * agents and the catalog, sends ordinary asks, and keeps one Work record.
 */
import type {
  AgentEndpoint,
  CollaborationEvent,
  CollaborationRecord,
  WorkItemRecord,
  WorkUpdateRequest,
} from "@openscout/protocol";

import { ScoutFlightWaitError } from "@openscout/runtime/client";
import { scoutAskHandler } from "../broker/ask.ts";
import { askRuntimeWithRetry } from "../broker/ask-runtime-retry.ts";
import type { ScoutAskCommand, ScoutAskReceipt } from "../broker/ask-types.ts";
import { loadScoutFlight, waitForScoutFlight } from "../broker/flights.ts";
import { scoutBrokerPaths } from "../broker/paths.ts";
import { recoverScoutAskRequestReceipt, resolveEffectiveAskRequesterId } from "../broker/request-receipt.ts";
import {
  brokerPostJson,
  brokerReadJson,
  loadScoutInvocationSnapshot,
  readScoutBrokerNode,
  readScoutBrokerTargetedWorkSnapshotResult,
  readScoutRuntimeCatalog,
  type ScoutFlightRecord,
} from "../broker/transport.ts";

export interface PlayLaunch {
  readonly harness: string | null;
  readonly model: string | null;
  /** From installed files and settings only. Nothing is started to find out. */
  readonly readiness?: { readonly installed: boolean; readonly ready: boolean; readonly detail: string };
}

export interface PlayFlight {
  readonly flight: ScoutFlightRecord;
  readonly answer?: string;
}

export interface PlayRuntime {
  node(): Promise<{ id: string; name: string } | null>;
  endpoints(agentId: string): Promise<readonly AgentEndpoint[]>;
  /** Null when no launch profile has this name. */
  launch(profile: string): Promise<PlayLaunch | null>;
  ask(command: ScoutAskCommand): Promise<ScoutAskReceipt>;
  createWork(record: WorkItemRecord, event: CollaborationEvent): Promise<void>;
  readWork(workId: string): Promise<WorkItemRecord | null>;
  updateWork(request: WorkUpdateRequest): Promise<void>;
  wait(flightId: string, invocationId: string | undefined, timeoutSeconds: number): Promise<void>;
  flight(ref: { invocationId?: string; flightId: string }): Promise<PlayFlight | null>;
}

async function readWorkById(baseUrl: string, workId: string): Promise<WorkItemRecord | null> {
  // The records route has no id filter. The created event gives the creation
  // time, and the creation-order cursor then starts exactly at this record.
  const events = await brokerReadJson<CollaborationEvent[]>(
    baseUrl, `${scoutBrokerPaths.v1.collaborationEvents}?${new URLSearchParams({ recordId: workId, limit: "500" })}`,
  );
  const createdAt = events.find((event) => event.recordId === workId && event.kind === "created")?.at;
  if (createdAt === undefined) return null;
  const query = new URLSearchParams({
    kind: "work_item", orderByCreatedAt: "true", afterCreatedAt: String(createdAt - 1), afterId: "~", limit: "50",
  });
  const records = await brokerReadJson<CollaborationRecord[]>(baseUrl, `${scoutBrokerPaths.v1.collaborationRecords}?${query}`);
  const record = records.find((candidate) => candidate.id === workId);
  return record?.kind === "work_item" ? record : null;
}

async function readFlight(baseUrl: string, ref: { invocationId?: string; flightId: string }): Promise<PlayFlight | null> {
  // A handoff can give the same ask a newer flight, so follow the invocation.
  const followed = ref.invocationId
    ? await loadScoutInvocationSnapshot(baseUrl, ref.invocationId).catch(() => null) : null;
  const flight = followed?.flight ?? await loadScoutFlight(baseUrl, ref.flightId);
  if (!flight) return null;
  let answer = flight.output?.trim();
  const replyId = flight.metadata?.replyMessageId;
  if (!answer && flight.state === "completed" && typeof replyId === "string") {
    const targeted = await readScoutBrokerTargetedWorkSnapshotResult(flight.id, baseUrl);
    answer = targeted.ok ? targeted.snapshot.messages[replyId]?.body.trim() : undefined;
  }
  return { flight, ...(answer ? { answer } : {}) };
}

export function createPlayRuntime(baseUrl: string, onRetry: () => void = () => {}): PlayRuntime {
  return {
    async node() {
      const node = await readScoutBrokerNode(baseUrl);
      return node ? { id: node.id, name: node.name ?? node.id } : null;
    },
    async endpoints(agentId) {
      const response = await brokerReadJson<{ endpoints?: AgentEndpoint[] }>(
        baseUrl, `${scoutBrokerPaths.v1.endpoints}?${new URLSearchParams({ agentId })}`,
      );
      return (response.endpoints ?? []).filter((endpoint) => endpoint.agentId === agentId);
    },
    async launch(profile) {
      const { loadHarnessCatalogSnapshot, resolveBrokerRuntimeProfile, resolveLaunchRuntime } = await import("@openscout/runtime/harnesses");
      if (!resolveBrokerRuntimeProfile(profile)) return null;
      const [snapshot, installed] = await Promise.all([readScoutRuntimeCatalog(baseUrl), loadHarnessCatalogSnapshot({ localOnly: true })]);
      const launch = resolveLaunchRuntime({ profile }, snapshot?.catalog);
      const report = installed.entries.find((entry) => entry.harness === launch.harness)?.readinessReport;
      return { ...launch, ...(report ? { readiness: { installed: report.installed, ready: report.ready, detail: report.detail } } : {}) };
    },
    async ask(command) {
      const outcome = await askRuntimeWithRetry({
        ask: () => scoutAskHandler(command, baseUrl),
        baseUrl: () => baseUrl,
        // The request id is fixed, so the runtime answers a repeat with the first receipt.
        canRetry: () => true,
        reconcileReceipt: () => recoverScoutAskRequestReceipt(baseUrl, {
          requestId: command.requestId!,
          requesterId: resolveEffectiveAskRequesterId(baseUrl, command),
        }),
        onRetry,
      });
      if (outcome.failure) throw outcome.failure;
      return outcome.receipt!;
    },
    async createWork(record, event) {
      await brokerPostJson(baseUrl, scoutBrokerPaths.v1.collaborationRecords, record);
      await brokerPostJson(baseUrl, scoutBrokerPaths.v1.collaborationEvents, event);
    },
    readWork: (workId) => readWorkById(baseUrl, workId),
    async updateWork(request) {
      await brokerPostJson(baseUrl, scoutBrokerPaths.v1.workUpdate, request);
    },
    async wait(flightId, invocationId, timeoutSeconds) {
      try {
        await waitForScoutFlight(baseUrl, flightId, { invocationId, timeoutSeconds, useStream: true, returnOnWaiting: false });
      } catch (error) {
        // Both terminal failures and timeouts need the final read, so the
        // operator still gets every other answer and the work can settle.
        if (!(error instanceof ScoutFlightWaitError) || error.kind === "unavailable") throw error;
      }
    },
    flight: (ref) => readFlight(baseUrl, ref),
  };
}

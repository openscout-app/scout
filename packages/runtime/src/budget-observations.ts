import { createHash } from "node:crypto";

import { readAdapterBudgetObservations } from "@openscout/agent-sessions/adapters/budget-observations";
import type {
  AgentEndpoint,
  BudgetQuotaWindowSnapshot,
  BudgetUsageRecord,
  FlightRecord,
} from "@openscout/protocol";
import type { AdapterBudgetQuotaWindowObservation, AdapterBudgetUsageObservation } from "@openscout/agent-sessions";

type BudgetEndpointObservations = {
  usage: BudgetUsageRecord[];
  quotaWindows: BudgetQuotaWindowSnapshot[];
};

const QUOTA_HISTORY_BUCKET_MS = 60 * 60 * 1000;

function stableHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 24);
}

function metadataRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function quotaWindowDedupKey(
  endpoint: AgentEndpoint,
  observation: AdapterBudgetQuotaWindowObservation,
): string {
  return [
    "endpoint",
    endpoint.id,
    "session",
    observation.sessionId ?? "",
    "quota",
    observation.windowKind ?? observation.label,
  ].join(":");
}

function quotaWindowSnapshotFromObservation(input: {
  endpoint: AgentEndpoint;
  observation: AdapterBudgetQuotaWindowObservation;
  id: string;
  metadata?: Record<string, unknown>;
}): BudgetQuotaWindowSnapshot {
  const { endpoint, observation } = input;
  return {
    id: input.id,
    source: observation.source,
    provider: observation.provider,
    harness: endpoint.harness,
    transport: endpoint.transport,
    model: observation.model,
    agentId: endpoint.agentId,
    endpointId: endpoint.id,
    sessionId: observation.sessionId,
    userId: observation.userId,
    accountId: observation.accountId,
    planType: observation.planType,
    label: observation.label,
    windowKind: observation.windowKind,
    usedPercent: observation.usedPercent,
    percentRemaining: observation.percentRemaining,
    used: observation.used,
    limit: observation.limit,
    resetAt: observation.resetAt,
    windowMs: observation.windowMs,
    capturedAt: observation.capturedAt,
    metadata: input.metadata ?? observation.metadata,
  };
}

export function budgetObservationsFromEndpoint(
  endpoint: AgentEndpoint,
  now = Date.now(),
): BudgetEndpointObservations {
  const metadata = metadataRecord(endpoint.metadata);
  const context = metadataRecord(metadata?.budgetContext) ?? metadata;
  const providerMeta = metadataRecord(metadata?.providerMeta) ?? metadata;
  const runtime = metadataRecord(metadata?.observedRuntime);
  const adapterType = stringValue(metadata?.pairingAdapterType) ?? stringValue(metadata?.adapterType) ?? endpoint.transport;
  const sessionId = stringValue(context?.sessionId) ?? stringValue(metadata?.externalSessionId) ?? endpoint.sessionId;
  const harness = adapterType === "pi" || adapterType === "pi_rpc" ? "pi" : endpoint.harness;
  const flightId = stringValue(context?.flightId);
  const adapterObservations = readAdapterBudgetObservations({
    id: endpoint.id,
    harness,
    transport: endpoint.transport,
    adapterType,
    model: stringValue(runtime?.model) ?? stringValue(metadata?.model),
    sessionId,
    projectRoot: endpoint.projectRoot,
    cwd: endpoint.cwd,
    providerMeta: {
      ...providerMeta,
      provider: providerMeta?.provider ?? runtime?.modelProvider ?? metadata?.provider,
      billingMode: providerMeta?.billingMode ?? metadata?.billingMode,
      planType: providerMeta?.planType ?? metadata?.planType,
      authMethodId: providerMeta?.authMethodId ?? metadata?.authMethodId,
      observeQuota: providerMeta?.observeQuota ?? metadata?.observeQuota,
      usage: metadata?.usage ?? providerMeta?.usage,
      usageTurnId: metadata?.usageTurnId ?? providerMeta?.usageTurnId,
      observeUsage: metadata?.observeUsage ?? providerMeta?.observeUsage,
    },
    lastSeenAt: numberValue(context?.occurredAt) ?? numberValue(metadata?.lastSeenAt),
  }, now);

  return {
    usage: adapterObservations.usage.map((observation) => {
      // observeUsage and unkeyed ACP updates are session snapshots, not
      // receipts for the last flight that touched the endpoint.
      const fallback = metadata?.usage ? flightId : undefined;
      return usageRecord(observation, harness, endpoint.transport,
        observation.turnId || fallback ? context : undefined, endpoint.id, endpoint.agentId, fallback);
    }),
    quotaWindows: adapterObservations.quotaWindows.flatMap((observation) => {
      const dedupKey = quotaWindowDedupKey(endpoint, observation);
      const historyBucket = Math.floor(observation.capturedAt / QUOTA_HISTORY_BUCKET_MS);
      const current = quotaWindowSnapshotFromObservation({
        endpoint,
        observation,
        id: `budget:quota:${stableHash(dedupKey)}`,
      });
      const history = quotaWindowSnapshotFromObservation({
        endpoint,
        observation,
        id: `budget:quota:history:${stableHash(`${dedupKey}:history:${historyBucket}`)}`,
        metadata: {
          ...observation.metadata,
          historyBucketMs: QUOTA_HISTORY_BUCKET_MS,
          historyBucketStartAt: historyBucket * QUOTA_HISTORY_BUCKET_MS,
        },
      });

      return [current, history];
    }),
  };
}

/** Direct flight writers may report a turn without upserting an endpoint. */
export function budgetUsageFromFlight(flight: FlightRecord): BudgetUsageRecord | undefined {
  const metadata = flight.metadata;
  const ack = metadataRecord(metadata?.dispatchAck);
  const usage = metadataRecord(metadata?.usage);
  if (!usage) return;
  const harness = stringValue(ack?.harness) ?? stringValue(metadata?.harness);
  const transport = stringValue(ack?.transport) ?? stringValue(metadata?.transport);
  const endpointId = stringValue(ack?.endpointId) ?? stringValue(metadata?.endpointId);
  const [observation] = readAdapterBudgetObservations({
    id: endpointId ?? flight.id, harness, transport,
    sessionId: stringValue(ack?.sessionId) ?? stringValue(metadata?.sessionId),
    model: stringValue(metadata?.model),
    providerMeta: { ...metadataRecord(metadata?.providerMeta), ...metadata },
  }, flight.completedAt ?? flight.startedAt ?? Date.now()).usage;
  if (!observation) return;
  return usageRecord(observation, harness, transport, {
    ...metadata, workId: metadata?.workId ?? metadata?.collaborationRecordId,
    flightId: flight.id, invocationId: flight.invocationId,
  }, endpointId, flight.targetAgentId, stringValue(ack?.nativeTurnId) ?? flight.id);
}

// Tail scanners already aggregate per-message Claude/Pi/Antigravity usage and
// cumulative Codex counters. Never persist their text or transcript paths.
export function transcriptBudgetUsage(
  session: import("./tail/session-usage.js").TailSessionUsage,
  at: number,
): BudgetUsageRecord | undefined {
  const { tokens, sessionId, source: harness } = session;
  if (!tokens || !session.complete || sessionId === session.transcriptPath) return;
  const [observation] = readAdapterBudgetObservations({
    id: sessionId, sessionId, harness, model: session.model ?? undefined,
    providerMeta: {
      billingMode: session.billingMode,
      usage: {
        inputTokens: tokens.input + tokens.cacheRead + tokens.cacheWrite,
        outputTokens: tokens.output, cacheReadInputTokens: tokens.cacheRead,
        cacheCreationInputTokens: tokens.cacheWrite, reasoningOutputTokens: tokens.reasoningOutput,
      },
    },
  }, at).usage;
  if (!observation) return;
  return usageRecord({ ...observation, source: "observed_transcript" }, harness, "transcript");
}

function usageRecord(
  observation: AdapterBudgetUsageObservation,
  harness?: string,
  transport?: string,
  context?: Record<string, unknown>,
  endpointId?: string,
  agentId?: string,
  fallbackTurnId?: string,
): BudgetUsageRecord {
  const turnId = observation.turnId ?? fallbackTurnId;
  const dedupKey = JSON.stringify([harness, observation.sessionId ?? endpointId, turnId ?? null]);
  return {
    id: `budget:usage:${stableHash(dedupKey)}`,
    scope: "harness_execution",
    source: turnId ? "provider_reported" : observation.source,
    provider: observation.provider,
    harness,
    transport,
    model: observation.model,
    agentId,
    endpointId,
    sessionId: observation.sessionId,
    flightId: stringValue(context?.flightId),
    invocationId: stringValue(context?.invocationId),
    workId: stringValue(context?.workId),
    conversationId: stringValue(context?.conversationId),
    messageId: stringValue(context?.messageId),
    projectRoot: observation.projectRoot,
    occurredAt: observation.occurredAt,
    inputTokens: observation.usage.inputTokens ?? undefined,
    outputTokens: observation.usage.outputTokens ?? undefined,
    reasoningOutputTokens: observation.usage.reasoningOutputTokens ?? undefined,
    cacheCreationInputTokens: observation.usage.cacheCreationInputTokens ?? undefined,
    cacheReadInputTokens: observation.usage.cacheReadInputTokens ?? undefined,
    totalTokens: observation.usage.totalTokens ?? undefined,
    billingMode: observation.estimate.billingMode,
    estimatedUsd: observation.estimatedUsd ?? null,
    billedUsd: observation.billedUsd,
    currency: "USD",
    dedupKey,
    metadata: { ...observation.metadata, ...(turnId ? { turnId } : {}) },
  };
}

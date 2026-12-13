import type { AgentHarness } from "./actors.js";
import type { DeliveryTransport, MetadataMap, ScoutId } from "./common.js";

export const BUDGET_USAGE_SCOPES = [
  "protocol_overhead",
  "harness_execution",
] as const;

export type BudgetUsageScope = typeof BUDGET_USAGE_SCOPES[number];

export const BUDGET_USAGE_SOURCES = [
  "provider_exact",
  "provider_reported",
  "provider_session_snapshot",
  "observed_transcript",
  "tokenizer_estimate",
  "char_heuristic",
  "manual_estimate",
] as const;

export type BudgetUsageSource = typeof BUDGET_USAGE_SOURCES[number];

export const BUDGET_BILLING_MODES = ["api", "subscription", "unknown"] as const;
export type BudgetBillingMode = typeof BUDGET_BILLING_MODES[number];

export interface BudgetUsageRecord {
  id: ScoutId;
  scope: BudgetUsageScope;
  source: BudgetUsageSource;
  provider?: string;
  harness?: AgentHarness | string;
  transport?: DeliveryTransport | string;
  model?: string;
  agentId?: ScoutId;
  endpointId?: ScoutId;
  sessionId?: ScoutId;
  projectRoot?: string;
  conversationId?: ScoutId;
  messageId?: ScoutId;
  invocationId?: ScoutId;
  flightId?: ScoutId;
  workId?: ScoutId;
  occurredAt: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  totalTokens?: number;
  billingMode?: BudgetBillingMode;
  estimatedUsd?: number | null;
  billedUsd?: number | null;
  currency?: string;
  dedupKey?: string;
  metadata?: MetadataMap;
  createdAt?: number;
}

/** POST /v1/budget/usage accepts one input or an array. Use one stable
 * key per independent turn or cumulative stream, never both for the same
 * tokens. Input includes cache reads/writes; output includes reasoning. */
export type BudgetUsageInput = Omit<BudgetUsageRecord, "id" | "createdAt" | "currency"> & {
  dedupKey: string;
  currency?: "USD";
};

/** Sums cover known amounts only. Unpriced events still contribute tokens. */
export interface BudgetUsageTotals {
  eventCount: number;
  unpricedEventCount: number;
  inputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  estimatedUsd: number | null;
  billedUsd: number | null;
}

/** GET /v1/budget/summary and GET /v1/budget/sessions/:id. */
export interface BudgetUsageSummary extends BudgetUsageTotals {
  firstOccurredAt: number | null;
  lastOccurredAt: number | null;
  models: string[];
  billingModes: BudgetBillingMode[];
  byBillingMode: Record<BudgetBillingMode, BudgetUsageTotals>;
  sources: BudgetUsageSource[];
}

export const BUDGET_QUOTA_WINDOW_SOURCES = [
  "provider_reported",
  "observed",
  "estimated",
  "manual",
] as const;

export type BudgetQuotaWindowSource = typeof BUDGET_QUOTA_WINDOW_SOURCES[number];

export interface BudgetQuotaWindowSnapshot {
  id: ScoutId;
  source: BudgetQuotaWindowSource;
  provider?: string;
  harness?: AgentHarness | string;
  transport?: DeliveryTransport | string;
  model?: string;
  agentId?: ScoutId;
  endpointId?: ScoutId;
  sessionId?: ScoutId;
  userId?: string;
  accountId?: string;
  planType?: string;
  label: "5h" | "weekly" | string;
  windowKind?: "primary" | "secondary" | "five_hour" | "weekly" | string;
  usedPercent?: number;
  percentRemaining?: number;
  used?: number;
  limit?: number;
  resetAt?: number;
  windowMs?: number;
  capturedAt: number;
  metadata?: MetadataMap;
  createdAt?: number;
}

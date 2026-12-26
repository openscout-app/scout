import { adapterEquivalentUsd, estimateAdapterCost, type AdapterCostUsage } from "../protocol/cost.js";
import { epochMs } from "../protocol/time.js";
import type {
  AdapterBudgetObservationInput,
  AdapterBudgetObservations,
  AdapterBudgetQuotaWindowObservation,
  AdapterBudgetUsageObservation,
} from "../protocol/budget-observations.js";

export type ObservedProviderBudgetOptions = {
  provider: string;
  includeQuotaWindows?: boolean;
  usageMetadataSource: string;
  quotaMetadataSource?: string;
};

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

function timestampValue(value: unknown): number | undefined {
  const parsedEpoch = epochMs(value);
  if (parsedEpoch !== undefined) {
    return parsedEpoch;
  }

  const text = stringValue(value);
  if (!text) return undefined;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasUsage(usage: AdapterCostUsage): boolean {
  return [
    usage.inputTokens,
    usage.outputTokens,
    usage.reasoningOutputTokens,
    usage.cacheReadInputTokens,
    usage.cacheCreationInputTokens,
    usage.totalTokens,
    usage.webSearchRequests,
    usage.webFetchRequests,
  ].some((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function observedProvider(
  input: AdapterBudgetObservationInput,
  providerMeta: Record<string, unknown> | undefined,
  fallbackProvider: string,
): string {
  const runtime = metadataRecord(providerMeta?.observeRuntime);
  return stringValue(providerMeta?.provider)
    ?? stringValue(runtime?.modelProvider)
    ?? fallbackProvider
    ?? input.harness
    ?? "unknown";
}

function observedModel(
  input: AdapterBudgetObservationInput,
  providerMeta: Record<string, unknown> | undefined,
): string | undefined {
  const runtime = metadataRecord(providerMeta?.observeRuntime);
  return stringValue(input.model)
    ?? stringValue(runtime?.model)
    ?? stringValue(providerMeta?.model);
}

function observedSessionId(
  input: AdapterBudgetObservationInput,
  providerMeta: Record<string, unknown> | undefined,
): string | undefined {
  return stringValue(input.sessionId)
    ?? stringValue(providerMeta?.externalSessionId)
    ?? stringValue(providerMeta?.threadId);
}

function observedAt(
  input: AdapterBudgetObservationInput,
  providerMeta: Record<string, unknown> | undefined,
  now: number,
): number {
  return timestampValue(input.lastSeenAt)
    ?? timestampValue(providerMeta?.lastSeenAt)
    ?? now;
}

function buildUsageObservation(
  input: AdapterBudgetObservationInput,
  options: ObservedProviderBudgetOptions,
  now: number,
): AdapterBudgetUsageObservation | null {
  const providerMeta = metadataRecord(input.providerMeta);
  const observed = metadataRecord(providerMeta?.observeUsage);
  const acp = metadataRecord(providerMeta?.acp);
  const reported = metadataRecord(providerMeta?.usage) ?? metadataRecord(acp?.usage);
  const raw = reported ?? observed;
  if (!raw) return null;

  // Canonical input includes both cache buckets. Claude history and Pi
  // report those separately; OpenAI and the Claude result normalizer do not.
  const cache = metadataRecord(raw.cache);
  const count = (...values: unknown[]) => values.map(numberValue)
    .find((n): n is number => n !== undefined && n >= 0 && Number.isSafeInteger(n));
  const read = count(raw.cacheReadInputTokens, raw.cachedInputTokens, raw.cached_input_tokens,
    raw.cache_read_input_tokens, raw.cacheRead, cache?.read, metadataRecord(raw.prompt_tokens_details)?.cached_tokens);
  const write = count(raw.cacheCreationInputTokens, raw.cacheWriteTokens, raw.cache_creation_input_tokens,
    raw.cacheWrite, cache?.write);
  const inputCount = count(raw.inputTokens, raw.input_tokens, raw.promptTokens, raw.prompt_tokens, raw.input);
  const outputCount = count(raw.outputTokens, raw.output_tokens, raw.completionTokens, raw.completion_tokens, raw.output);
  const reasoning = count(raw.reasoningOutputTokens, raw.reasoningTokens, raw.reasoning_output_tokens,
    raw.reasoning, metadataRecord(raw.completion_tokens_details)?.reasoning_tokens);
  const splitInput = raw.input !== undefined || raw.cache_read_input_tokens !== undefined
    || raw.cache_creation_input_tokens !== undefined || (raw === observed &&
      (options.provider === "anthropic" || input.harness === "pi" || input.transport === "pi_rpc" || input.adapterType === "pi"));
  const usage: AdapterCostUsage = {
    inputTokens: splitInput && (inputCount != null || read != null || write != null)
      ? (inputCount ?? 0) + (read ?? 0) + (write ?? 0) : inputCount,
    outputTokens: cache && raw.reasoning !== undefined ? (outputCount ?? 0) + (reasoning ?? 0) : outputCount,
    reasoningOutputTokens: reasoning,
    cacheReadInputTokens: read,
    cacheCreationInputTokens: write,
    totalTokens: count(raw.totalTokens, raw.total_tokens),
    webSearchRequests: count(raw.webSearchRequests),
    webFetchRequests: count(raw.webFetchRequests),
    planType: stringValue(raw.planType) ?? stringValue(raw.plan_type) ?? stringValue(providerMeta?.planType)
      ?? stringValue(acp?.planType) ?? stringValue(observed?.planType)
      ?? stringValue(metadataRecord(providerMeta?.observeQuota)?.planType),
  };
  const cost = metadataRecord(raw.cost);
  const usd = (...values: unknown[]) => values.map(numberValue).find((n): n is number => n !== undefined && n >= 0);
  const billed = usd(raw.billedUsd, raw.billed_usd);
  // Pi cost.total and Claude total_cost_usd are list-price estimates.
  const claude = options.provider === "anthropic";
  const equivalent = usd(raw.estimatedUsd, raw.total_cost_usd, cost?.total || undefined, claude ? raw.costUsd : undefined);
  const reportedUsd = usd(claude ? undefined : raw.costUsd, raw.cost_usd, cost?.currency === "USD" ? cost.amount : undefined);
  if (!hasUsage(usage) && billed === undefined && equivalent === undefined && reportedUsd === undefined) return null;

  const provider = stringValue(raw.provider) ?? observedProvider(input, providerMeta, options.provider);
  const model = stringValue(raw.model) ?? observedModel(input, providerMeta);
  const occurredAt = timestampValue(raw.occurredAt) ?? observedAt(input, providerMeta, now);
  const mode = raw.billingMode ?? raw.billing_mode ?? providerMeta?.billingMode ?? acp?.billingMode;
  const authMethod = stringValue(raw.authMethodId) ?? stringValue(raw.apiKeySource) ?? stringValue(raw.authMode)
    ?? stringValue(providerMeta?.authMethodId) ?? stringValue(providerMeta?.apiKeySource)
    ?? stringValue(providerMeta?.authMode) ?? stringValue(acp?.authMethodId);
  const estimate = estimateAdapterCost({
    provider, adapterType: input.adapterType ?? input.harness ?? input.transport,
    model, usage, capturedAt: occurredAt,
    authMethod, billedUsd: billed, reportedUsd,
    billingMode: mode === "subscription" || mode === "api" || mode === "unknown" ? mode : undefined,
  });
  const subscription = estimate.billingMode === "subscription";
  // observeUsage is a lifetime view even if a previous turn id survives.
  const turnId = reported
    ? stringValue(reported.turnId) ?? stringValue(providerMeta?.usageTurnId) ?? stringValue(acp?.usageTurnId)
    : undefined;
  return {
    source: turnId ? "provider_reported" : "provider_session_snapshot",
    turnId,
    billedUsd: subscription ? 0 : billed ?? reportedUsd,
    estimatedUsd: adapterEquivalentUsd(estimate, equivalent),
    provider: estimate.provider === "unknown" ? provider : estimate.provider,
    model,
    sessionId: observedSessionId(input, providerMeta),
    projectRoot: input.projectRoot ?? input.cwd,
    occurredAt,
    usage: { ...usage, totalTokens: estimate.usage.total },
    estimate,
    metadata: {
      billingMode: estimate.billingMode,
      rateCardSource: estimate.rateCardSource,
      source: options.usageMetadataSource,
      ...(usage.planType ? { planType: usage.planType } : {}),
    },
  };
}

function quotaWindowLabel(window: Record<string, unknown>, index: number): string {
  return stringValue(window.label)
    ?? (stringValue(window.windowKind) === "secondary" ? "weekly" : undefined)
    ?? (index === 0 ? "5h" : "weekly");
}

function buildQuotaWindowObservations(
  input: AdapterBudgetObservationInput,
  options: ObservedProviderBudgetOptions,
  now: number,
): AdapterBudgetQuotaWindowObservation[] {
  if (!options.includeQuotaWindows) {
    return [];
  }

  const providerMeta = metadataRecord(input.providerMeta);
  const observeQuota = metadataRecord(providerMeta?.observeQuota);
  const rawWindows = Array.isArray(observeQuota?.windows) ? observeQuota.windows : [];
  if (rawWindows.length === 0) {
    return [];
  }

  const provider = observedProvider(input, providerMeta, options.provider);
  const model = observedModel(input, providerMeta);
  const sessionId = observedSessionId(input, providerMeta);
  const capturedAt = timestampValue(observeQuota?.capturedAt)
    ?? observedAt(input, providerMeta, now);
  const planType = stringValue(observeQuota?.planType);
  const userId = stringValue(observeQuota?.userId);
  const accountId = stringValue(observeQuota?.accountId);

  return rawWindows.flatMap((value, index) => {
    const window = metadataRecord(value);
    if (!window) {
      return [];
    }

    const usedPercent = numberValue(window.usedPercent);
    const percentRemaining = numberValue(window.percentRemaining)
      ?? (usedPercent === undefined ? undefined : Math.max(0, 100 - usedPercent));

    return [{
      source: "provider_reported",
      provider,
      model,
      sessionId,
      userId,
      accountId,
      planType,
      label: quotaWindowLabel(window, index),
      windowKind: stringValue(window.windowKind),
      usedPercent,
      percentRemaining,
      used: numberValue(window.used),
      limit: numberValue(window.limit),
      resetAt: timestampValue(window.resetAt),
      windowMs: numberValue(window.windowMs),
      capturedAt,
      metadata: {
        source: options.quotaMetadataSource ?? options.usageMetadataSource,
      },
    }];
  });
}

export function readObservedProviderBudgetObservations(
  input: AdapterBudgetObservationInput,
  options: ObservedProviderBudgetOptions,
  now = Date.now(),
): AdapterBudgetObservations {
  const usage = buildUsageObservation(input, options, now);
  return {
    usage: usage ? [usage] : [],
    quotaWindows: buildQuotaWindowObservations(input, options, now),
  };
}

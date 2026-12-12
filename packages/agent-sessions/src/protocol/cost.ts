import type { BudgetBillingMode } from "@openscout/protocol";

export type AdapterCostProvider = "openai" | "anthropic" | "google" | "xai" | "moonshot" | "unknown";

export type AdapterCostUsage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  reasoningOutputTokens?: number | null;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  totalTokens?: number | null;
  webSearchRequests?: number | null;
  webFetchRequests?: number | null;
  planType?: string | null;
};

export type AdapterSubscriptionWindowSnapshot = {
  label: "5h" | "weekly" | string;
  capturedAt: number;
  percentRemaining: number | null;
  used: number | null;
  limit: number | null;
  resetAt: number | null;
  source: "provider" | "observed" | "estimated";
};

export type AdapterCostInput = {
  provider?: string | null;
  adapterType?: string | null;
  model?: string | null;
  usage?: AdapterCostUsage | null;
  billingMode?: BudgetBillingMode | null;
  authMethod?: string | null;
  billedUsd?: number | null;
  /** A generic cost signal is weaker than an explicit plan or invoice. */
  reportedUsd?: number | null;
  capturedAt?: number | null;
  subscriptionWindows?: AdapterSubscriptionWindowSnapshot[] | null;
};

export type AdapterCostRateCard = {
  provider: AdapterCostProvider;
  model: string;
  inputPerM: number;
  cachedInputPerM: number | null;
  cacheWritePerM: number | null;
  outputPerM: number;
  webSearchPer1K?: number | null;
};

export type AdapterTokenBreakdown = {
  input: number | null;
  uncachedInput: number | null;
  cachedInput: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoningOutput: number | null;
  total: number | null;
  webSearchRequests: number | null;
  webFetchRequests: number | null;
};

export type AdapterCostLineItem = {
  key: "input" | "cached_input" | "cache_write" | "output" | "web_search";
  label: string;
  quantity: number;
  unit: "tokens" | "requests";
  rate: number;
  billedRate: number;
  costUsd: number;
  billedCostUsd: number;
};

export type AdapterCostEstimate = {
  provider: AdapterCostProvider;
  model: string | null;
  rateCard: AdapterCostRateCard | null;
  rateCardSource: "exact" | "alias" | "provider-default" | "unknown";
  capturedAt: number;
  usage: AdapterTokenBreakdown;
  lineItems: AdapterCostLineItem[];
  totalUsd: number | null;
  billedTotalUsd: number | null;
  billingMode: BudgetBillingMode;
  subscriptionWindows: AdapterSubscriptionWindowSnapshot[];
};

const PROVIDER_HINTS = new Map<string, AdapterCostProvider>([
  ...["openai", "openai-codex", "codex", "codex_app_server"].map(id => [id, "openai"] as const),
  ...["anthropic", "claude", "claude-code", "claude_stream_json"].map(id => [id, "anthropic"] as const),
  ...["google", "google-antigravity", "gemini", "antigravity", "antigravity-acp", "antigravity_acp"].map(id => [id, "google"] as const),
  ...["xai", "x-ai", "grok", "grok-acp", "grok_acp"].map(id => [id, "xai"] as const),
  ...["moonshot", "moonshotai", "kimi", "kimi-acp", "kimi_acp"].map(id => [id, "moonshot"] as const),
]);

// The runtime catalog knows the provider for these ids, but the pinned
// economics snapshot has no corresponding rates.
const UNPRICED_OPENAI_IDS = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]);

const RATE_CARDS: Record<string, AdapterCostRateCard> = {
  // Community estimates from model-economics.generated.ts (2026-11-10),
  // not verified invoices. No cache discounts published in that snapshot;
  // cache tokens use the base input rate. GPT-6.2 and gpt-6.3-astra lack
  // entries and intentionally have no card.
  "openai:gpt-5.6": { provider: "openai", model: "gpt-5.6", inputPerM: 4, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 20 },
  "openai:gpt-5.6-luna": { provider: "openai", model: "gpt-5.6-luna", inputPerM: 0.2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 1.2 },
  "openai:gpt-5.6-sol": { provider: "openai", model: "gpt-5.6-sol", inputPerM: 4, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 20 },
  "openai:gpt-5.6-terra": { provider: "openai", model: "gpt-5.6-terra", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 12 },
  "openai:gpt-6-astra": { provider: "openai", model: "gpt-6-astra", inputPerM: 10, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 50 },
  "openai:gpt-6-luna": { provider: "openai", model: "gpt-6-luna", inputPerM: 0.1, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 0.5 },
  "openai:gpt-6-sol": { provider: "openai", model: "gpt-6-sol", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 10 },
  "openai:gpt-6.1-sol": { provider: "openai", model: "gpt-6.1-sol", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 10 },
  "openai:gpt-6.1-terra": { provider: "openai", model: "gpt-6.1-terra", inputPerM: 1, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 5 },
  "google:gemini-2.5-flash": { provider: "google", model: "gemini-2.5-flash", inputPerM: 0.3, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 2.5 },
  "google:gemini-2.5-pro": { provider: "google", model: "gemini-2.5-pro", inputPerM: 1.25, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 10 },
  "google:gemini-3-flash-preview": { provider: "google", model: "gemini-3-flash-preview", inputPerM: 0.5, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 3 },
  "google:gemini-3.1-pro-preview": { provider: "google", model: "gemini-3.1-pro-preview", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 12 },
  "google:gemini-3.5-flash": { provider: "google", model: "gemini-3.5-flash", inputPerM: 1.5, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 9 },
  "google:gemini-3.6-flash": { provider: "google", model: "gemini-3.6-flash", inputPerM: 0.75, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 3.75 },
  "google:gemini-3.7-flash": { provider: "google", model: "gemini-3.7-flash", inputPerM: 0.75, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 3.75 },
  "google:gemini-3.8-flash": { provider: "google", model: "gemini-3.8-flash", inputPerM: 0.75, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 3.75 },
  "google:gemini-4-argon": { provider: "google", model: "gemini-4-argon", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 10 },
  "google:gemini-4-carbon": { provider: "google", model: "gemini-4-carbon", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 10 },
  "xai:grok-4.3": { provider: "xai", model: "grok-4.3", inputPerM: 1.25, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 2.5 },
  "xai:grok-4.5": { provider: "xai", model: "grok-4.5", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 6 },
  "xai:grok-4.6": { provider: "xai", model: "grok-4.6", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 6 },
  "xai:grok-4.7": { provider: "xai", model: "grok-4.7", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 6 },
  "xai:grok-build-0.1": { provider: "xai", model: "grok-build-0.1", inputPerM: 1, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 2 },
  "moonshot:kimi-k2.6": { provider: "moonshot", model: "kimi-k2.6", inputPerM: 0.95, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 4 },
  "moonshot:kimi-k2.7-code": { provider: "moonshot", model: "kimi-k2.7-code", inputPerM: 0.95, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 4 },
  "moonshot:kimi-k2.7-code-highspeed": { provider: "moonshot", model: "kimi-k2.7-code-highspeed", inputPerM: 1.9, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 8 },
  "moonshot:kimi-k3": { provider: "moonshot", model: "kimi-k3", inputPerM: 3, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 15 },
  "moonshot:kimi-k3.1-pro": { provider: "moonshot", model: "kimi-k3.1-pro", inputPerM: 2, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 10 },
  "moonshot:kimi-k3.1-pro-highspeed": { provider: "moonshot", model: "kimi-k3.1-pro-highspeed", inputPerM: 4, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 20 },
  "openai:gpt-5.5": { provider: "openai", model: "gpt-5.5", inputPerM: 5, cachedInputPerM: 0.5, cacheWritePerM: null, outputPerM: 30, webSearchPer1K: 10 },
  "openai:gpt-5.5-pro": { provider: "openai", model: "gpt-5.5-pro", inputPerM: 30, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 180, webSearchPer1K: 10 },
  "openai:gpt-5.4": { provider: "openai", model: "gpt-5.4", inputPerM: 2.5, cachedInputPerM: 0.25, cacheWritePerM: null, outputPerM: 15, webSearchPer1K: 10 },
  "openai:gpt-5.4-mini": { provider: "openai", model: "gpt-5.4-mini", inputPerM: 0.75, cachedInputPerM: 0.075, cacheWritePerM: null, outputPerM: 4.5, webSearchPer1K: 10 },
  "openai:gpt-5.4-nano": { provider: "openai", model: "gpt-5.4-nano", inputPerM: 0.2, cachedInputPerM: 0.02, cacheWritePerM: null, outputPerM: 1.25, webSearchPer1K: 10 },
  "openai:gpt-5.4-pro": { provider: "openai", model: "gpt-5.4-pro", inputPerM: 30, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 180, webSearchPer1K: 10 },
  "openai:gpt-5.3-codex": { provider: "openai", model: "gpt-5.3-codex", inputPerM: 1.75, cachedInputPerM: 0.175, cacheWritePerM: null, outputPerM: 14, webSearchPer1K: 10 },
  "openai:gpt-5.3-chat-latest": { provider: "openai", model: "gpt-5.3-chat-latest", inputPerM: 1.75, cachedInputPerM: 0.175, cacheWritePerM: null, outputPerM: 14, webSearchPer1K: 10 },
  "openai:gpt-5.2": { provider: "openai", model: "gpt-5.2", inputPerM: 1.75, cachedInputPerM: 0.175, cacheWritePerM: null, outputPerM: 14, webSearchPer1K: 10 },
  "openai:gpt-5.2-codex": { provider: "openai", model: "gpt-5.2-codex", inputPerM: 1.75, cachedInputPerM: 0.175, cacheWritePerM: null, outputPerM: 14, webSearchPer1K: 10 },
  "openai:gpt-5.2-chat-latest": { provider: "openai", model: "gpt-5.2-chat-latest", inputPerM: 1.75, cachedInputPerM: 0.175, cacheWritePerM: null, outputPerM: 14, webSearchPer1K: 10 },
  "openai:gpt-5.2-pro": { provider: "openai", model: "gpt-5.2-pro", inputPerM: 21, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 168, webSearchPer1K: 10 },
  "openai:gpt-5.1": { provider: "openai", model: "gpt-5.1", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5.1-codex": { provider: "openai", model: "gpt-5.1-codex", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5.1-codex-max": { provider: "openai", model: "gpt-5.1-codex-max", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5.1-chat-latest": { provider: "openai", model: "gpt-5.1-chat-latest", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5": { provider: "openai", model: "gpt-5", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5-codex": { provider: "openai", model: "gpt-5-codex", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5-chat-latest": { provider: "openai", model: "gpt-5-chat-latest", inputPerM: 1.25, cachedInputPerM: 0.125, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-5-mini": { provider: "openai", model: "gpt-5-mini", inputPerM: 0.25, cachedInputPerM: 0.025, cacheWritePerM: null, outputPerM: 2, webSearchPer1K: 10 },
  "openai:gpt-5-nano": { provider: "openai", model: "gpt-5-nano", inputPerM: 0.05, cachedInputPerM: 0.005, cacheWritePerM: null, outputPerM: 0.4, webSearchPer1K: 10 },
  "openai:gpt-5-pro": { provider: "openai", model: "gpt-5-pro", inputPerM: 15, cachedInputPerM: null, cacheWritePerM: null, outputPerM: 120, webSearchPer1K: 10 },
  "openai:gpt-4.1": { provider: "openai", model: "gpt-4.1", inputPerM: 2, cachedInputPerM: 0.5, cacheWritePerM: null, outputPerM: 8, webSearchPer1K: 10 },
  "openai:gpt-4.1-mini": { provider: "openai", model: "gpt-4.1-mini", inputPerM: 0.4, cachedInputPerM: 0.1, cacheWritePerM: null, outputPerM: 1.6, webSearchPer1K: 10 },
  "openai:gpt-4.1-nano": { provider: "openai", model: "gpt-4.1-nano", inputPerM: 0.1, cachedInputPerM: 0.025, cacheWritePerM: null, outputPerM: 0.4, webSearchPer1K: 10 },
  "openai:gpt-4o": { provider: "openai", model: "gpt-4o", inputPerM: 2.5, cachedInputPerM: 1.25, cacheWritePerM: null, outputPerM: 10, webSearchPer1K: 10 },
  "openai:gpt-4o-mini": { provider: "openai", model: "gpt-4o-mini", inputPerM: 0.15, cachedInputPerM: 0.075, cacheWritePerM: null, outputPerM: 0.6, webSearchPer1K: 10 },
  "anthropic:claude-fable-5.2": { provider: "anthropic", model: "claude-fable-5.2", inputPerM: 8, cachedInputPerM: 0.8, cacheWritePerM: 10, outputPerM: 40, webSearchPer1K: 10 },
  "anthropic:claude-fable-5.1": { provider: "anthropic", model: "claude-fable-5.1", inputPerM: 10, cachedInputPerM: 1, cacheWritePerM: 12.5, outputPerM: 50, webSearchPer1K: 10 },
  "anthropic:claude-fable-5": { provider: "anthropic", model: "claude-fable-5", inputPerM: 10, cachedInputPerM: 1, cacheWritePerM: 12.5, outputPerM: 50, webSearchPer1K: 10 },
  "anthropic:claude-opus-5.5": { provider: "anthropic", model: "claude-opus-5.5", inputPerM: 4, cachedInputPerM: 0.4, cacheWritePerM: 5, outputPerM: 20, webSearchPer1K: 10 },
  "anthropic:claude-sonnet-5.5": { provider: "anthropic", model: "claude-sonnet-5.5", inputPerM: 2, cachedInputPerM: 0.2, cacheWritePerM: 2.5, outputPerM: 10, webSearchPer1K: 10 },
  // Haiku 5.5 bills prompts above 100K tokens at $0.50/$2.50; this card holds the base tier.
  "anthropic:claude-haiku-5.5": { provider: "anthropic", model: "claude-haiku-5.5", inputPerM: 0.1, cachedInputPerM: 0.01, cacheWritePerM: 0.125, outputPerM: 0.5, webSearchPer1K: 10 },
  "anthropic:claude-opus-5": { provider: "anthropic", model: "claude-opus-5", inputPerM: 5, cachedInputPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25, webSearchPer1K: 10 },
  "anthropic:claude-sonnet-5": { provider: "anthropic", model: "claude-sonnet-5", inputPerM: 2, cachedInputPerM: 0.2, cacheWritePerM: 2.5, outputPerM: 10, webSearchPer1K: 10 },
  "anthropic:claude-opus-4.8": { provider: "anthropic", model: "claude-opus-4.8", inputPerM: 5, cachedInputPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25, webSearchPer1K: 10 },
  "anthropic:claude-opus-4.7": { provider: "anthropic", model: "claude-opus-4.7", inputPerM: 5, cachedInputPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25, webSearchPer1K: 10 },
  "anthropic:claude-opus-4.6": { provider: "anthropic", model: "claude-opus-4.6", inputPerM: 5, cachedInputPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25, webSearchPer1K: 10 },
  "anthropic:claude-opus-4.5": { provider: "anthropic", model: "claude-opus-4.5", inputPerM: 5, cachedInputPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25, webSearchPer1K: 10 },
  "anthropic:claude-opus-4.1": { provider: "anthropic", model: "claude-opus-4.1", inputPerM: 15, cachedInputPerM: 1.5, cacheWritePerM: 18.75, outputPerM: 75, webSearchPer1K: 10 },
  "anthropic:claude-opus-4": { provider: "anthropic", model: "claude-opus-4", inputPerM: 15, cachedInputPerM: 1.5, cacheWritePerM: 18.75, outputPerM: 75, webSearchPer1K: 10 },
  "anthropic:claude-sonnet-4.6": { provider: "anthropic", model: "claude-sonnet-4.6", inputPerM: 3, cachedInputPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15, webSearchPer1K: 10 },
  "anthropic:claude-sonnet-4.5": { provider: "anthropic", model: "claude-sonnet-4.5", inputPerM: 3, cachedInputPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15, webSearchPer1K: 10 },
  "anthropic:claude-sonnet-4": { provider: "anthropic", model: "claude-sonnet-4", inputPerM: 3, cachedInputPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15, webSearchPer1K: 10 },
  "anthropic:claude-3-7-sonnet": { provider: "anthropic", model: "claude-3-7-sonnet", inputPerM: 3, cachedInputPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15, webSearchPer1K: 10 },
  "anthropic:claude-haiku-4.5": { provider: "anthropic", model: "claude-haiku-4.5", inputPerM: 1, cachedInputPerM: 0.1, cacheWritePerM: 1.25, outputPerM: 5, webSearchPer1K: 10 },
};

/**
 * Two layers, both explicit. Layer 1 maps each string a harness or API
 * reports to one card key: a card answers to its own `model` name plus the
 * extra spellings listed here. Layer 2 is RATE_CARDS, which holds the
 * provider and prices. A string in neither layer is not priced. Add new ids
 * and snapshots here rather than matching names by pattern.
 */
const CARD_MODEL_IDS: Record<string, readonly string[]> = {
  "openai:gpt-5.6": ["gpt-5-6"],
  "openai:gpt-5.6-luna": ["gpt-5-6-luna"],
  "openai:gpt-5.6-sol": ["gpt-5-6-sol"],
  "openai:gpt-5.6-terra": ["gpt-5-6-terra"],
  "openai:gpt-6.1-sol": ["gpt-6-1-sol"],
  "openai:gpt-6.1-terra": ["gpt-6-1-terra"],
  "google:gemini-2.5-flash": ["gemini-2-5-flash"],
  "google:gemini-2.5-pro": ["gemini-2-5-pro"],
  "google:gemini-3.1-pro-preview": ["gemini-3-1-pro-preview"],
  "google:gemini-3.5-flash": ["gemini-3-5-flash"],
  "google:gemini-3.6-flash": ["gemini-3-6-flash"],
  "google:gemini-3.7-flash": ["gemini-3-7-flash"],
  "google:gemini-3.8-flash": ["gemini-3-8-flash"],
  "xai:grok-4.3": ["grok-4-3"],
  "xai:grok-4.5": ["grok-4-5"],
  "xai:grok-4.6": ["grok-4-6"],
  "xai:grok-4.7": ["grok-4-7"],
  "xai:grok-build-0.1": ["grok-build-0-1"],
  "moonshot:kimi-k2.6": ["kimi-k2-6"],
  "moonshot:kimi-k2.7-code": ["kimi-k2-7-code"],
  "moonshot:kimi-k2.7-code-highspeed": ["kimi-k2-7-code-highspeed"],
  "moonshot:kimi-k3.1-pro": ["kimi-k3-1-pro"],
  "moonshot:kimi-k3.1-pro-highspeed": ["kimi-k3-1-pro-highspeed"],
  "anthropic:claude-fable-5.2": ["claude-fable-5-2"],
  "anthropic:claude-fable-5.1": ["claude-fable-5-1"],
  "anthropic:claude-fable-5": ["claude-fable-5"],
  "anthropic:claude-opus-5.5": ["claude-opus-5-5"],
  "anthropic:claude-sonnet-5.5": ["claude-sonnet-5-5"],
  "anthropic:claude-haiku-5.5": ["claude-haiku-5-5"],
  "anthropic:claude-opus-5": ["claude-opus-5"],
  "anthropic:claude-sonnet-5": ["claude-sonnet-5"],
  "anthropic:claude-opus-4.8": ["claude-opus-4-8"],
  "anthropic:claude-opus-4.7": ["claude-opus-4-7"],
  "anthropic:claude-opus-4.6": ["claude-opus-4-6"],
  "anthropic:claude-opus-4.5": ["claude-opus-4-5", "claude-opus-4-5-20251101"],
  "anthropic:claude-opus-4.1": ["claude-opus-4-1", "claude-opus-4-1-20250805"],
  "anthropic:claude-opus-4": ["claude-opus-4-0", "claude-opus-4-20250514"],
  "anthropic:claude-sonnet-4.6": ["claude-sonnet-4-6"],
  "anthropic:claude-sonnet-4.5": ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"],
  "anthropic:claude-sonnet-4": ["claude-sonnet-4-0", "claude-sonnet-4-20250514"],
  "anthropic:claude-3-7-sonnet": ["claude-3-7-sonnet-latest", "claude-3-7-sonnet-20250219"],
  "anthropic:claude-haiku-4.5": ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
};

/** Layer 1: reported model string -> card key. */
const MODEL_ID_CARDS = new Map<string, string>([
  ...Object.entries(RATE_CARDS).map(([key, card]) => [card.model, key] as const),
  ...Object.entries(CARD_MODEL_IDS).flatMap(([key, ids]) => ids.map((id) => [id, key] as const)),
]);

/** The card a reported model string names, if any. */
function cardForModel(model: string | null): AdapterCostRateCard | null {
  const key = model ? MODEL_ID_CARDS.get(model) : undefined;
  return key ? RATE_CARDS[key] ?? null : null;
}

export function normalizeAdapterCostProvider(input: {
  provider?: string | null;
  adapterType?: string | null;
  model?: string | null;
}): AdapterCostProvider {
  const provider = input.provider?.trim().toLowerCase() ?? "";
  const adapterType = input.adapterType?.trim().toLowerCase() ?? "";
  const model = input.model?.trim().toLowerCase() ?? "";
  // Pi and OpenCode are transports, not providers. OpenCode may carry
  // provider/model#variant; strip only that explicit transport envelope.
  const [prefix] = model.split("/");
  return PROVIDER_HINTS.get(provider)
    ?? (model.includes("/") ? PROVIDER_HINTS.get(prefix!) : undefined)
    ?? PROVIDER_HINTS.get(adapterType)
    ?? cardForModel(model)?.provider
    ?? (UNPRICED_OPENAI_IDS.has(model) ? "openai" : "unknown");
}

export function normalizeAdapterCostModel(model: string | null | undefined): string | null {
  if (!model) return null;
  // Only remove a recognized transport envelope, not a model suffix.
  const id = model.trim().toLowerCase();
  const [prefix, name, extra] = id.split("/");
  return name && extra === undefined && PROVIDER_HINTS.has(prefix!) ? name.split("#")[0]! : id;
}

export function adapterTokenBreakdown(usage: AdapterCostUsage | null | undefined): AdapterTokenBreakdown {
  const cachedInput = numberOrNull(usage?.cacheReadInputTokens);
  const cacheWrite = numberOrNull(usage?.cacheCreationInputTokens);
  const reasoningOutput = numberOrNull(usage?.reasoningOutputTokens);
  const input = numberOrNull(usage?.inputTokens)
    ?? (cachedInput == null && cacheWrite == null ? null : (cachedInput ?? 0) + (cacheWrite ?? 0));
  const output = numberOrNull(usage?.outputTokens) ?? reasoningOutput;
  const reported = numberOrNull(usage?.totalTokens);
  const total = input == null && output == null ? reported : Math.max(reported ?? 0, (input ?? 0) + (output ?? 0));
  return {
    input,
    uncachedInput: input == null ? null : Math.max(0, input - (cachedInput ?? 0) - (cacheWrite ?? 0)),
    cachedInput,
    cacheWrite,
    output,
    reasoningOutput,
    total,
    webSearchRequests: numberOrNull(usage?.webSearchRequests),
    webFetchRequests: numberOrNull(usage?.webFetchRequests),
  };
}

export function estimateAdapterCost(input: AdapterCostInput): AdapterCostEstimate {
  const provider = normalizeAdapterCostProvider(input);
  const model = normalizeAdapterCostModel(input.model);
  const usage = adapterTokenBreakdown(input.usage);
  const resolved = resolveRateCard(provider, model);
  const billingMode = resolveBillingMode(input);
  if (!resolved.rateCard) {
    return {
      provider,
      model,
      rateCard: null,
      rateCardSource: "unknown",
      capturedAt: input.capturedAt ?? Date.now(),
      usage,
      lineItems: [],
      totalUsd: null,
      billedTotalUsd: billingMode === "subscription" ? 0 : input.billedUsd ?? null,
      billingMode,
      subscriptionWindows: input.subscriptionWindows ?? [],
    };
  }

  const rateCard = resolved.rateCard;
  const uncachedInput = usage.uncachedInput ?? usage.input ?? 0;
  const cachedInput = usage.cachedInput ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const output = usage.output ?? 0;
  const webSearchRequests = usage.webSearchRequests ?? 0;
  const lineItems: AdapterCostLineItem[] = [
    tokenLine("input", "Input", uncachedInput, rateCard.inputPerM, billingMode),
    tokenLine("cached_input", "Cached input", cachedInput, rateCard.cachedInputPerM ?? rateCard.inputPerM, billingMode),
    tokenLine("cache_write", "Cache write", cacheWrite, rateCard.cacheWritePerM ?? rateCard.inputPerM, billingMode),
    tokenLine("output", "Output", output, rateCard.outputPerM, billingMode),
    {
      key: "web_search" as const,
      label: "Web search",
      quantity: webSearchRequests,
      unit: "requests" as const,
      rate: rateCard.webSearchPer1K ?? 0,
      billedRate: billingMode === "subscription" ? 0 : (rateCard.webSearchPer1K ?? 0),
      costUsd: (webSearchRequests / 1_000) * (rateCard.webSearchPer1K ?? 0),
      billedCostUsd: billingMode === "subscription" ? 0 : (webSearchRequests / 1_000) * (rateCard.webSearchPer1K ?? 0),
    },
  ].filter((item) => item.quantity > 0);

  // A total alone cannot be split across differently priced input/output.
  const totalUsd = lineItems.length || usage.total === 0
    ? lineItems.reduce((sum, item) => sum + item.costUsd, 0) : null;
  return {
    provider,
    model,
    rateCard,
    rateCardSource: resolved.source,
    capturedAt: input.capturedAt ?? Date.now(),
    usage,
    lineItems,
    totalUsd,
    billedTotalUsd: billingMode === "subscription" ? 0 : input.billedUsd ?? (billingMode === "api" ? totalUsd : null),
    billingMode,
    subscriptionWindows: input.subscriptionWindows ?? [],
  };
}

/** A zero charge is not a zero list price. An unpriced model may
 * still have a provider-supplied API-equivalent estimate. */
export function adapterEquivalentUsd(estimate: AdapterCostEstimate, reported?: number | null): number | null {
  if (estimate.billingMode === "subscription") return estimate.totalUsd ?? (reported || null);
  return reported || estimate.totalUsd;
}

function resolveRateCard(
  provider: AdapterCostProvider,
  model: string | null,
): { rateCard: AdapterCostRateCard | null; source: AdapterCostEstimate["rateCardSource"] } {
  const card = cardForModel(model);
  // No card, or a card from another provider: no price. Never an older
  // model's rates guessed from the name.
  if (!card || card.provider !== provider) return { rateCard: null, source: "unknown" };
  return { rateCard: card, source: card.model === model ? "exact" : "alias" };
}

function tokenLine(
  key: Extract<AdapterCostLineItem["key"], "input" | "cached_input" | "cache_write" | "output">,
  label: string,
  quantity: number,
  rate: number,
  billingMode: AdapterCostEstimate["billingMode"],
): AdapterCostLineItem {
  const billedRate = billingMode === "subscription" ? 0 : rate;
  return {
    key,
    label,
    quantity,
    unit: "tokens",
    rate,
    billedRate,
    costUsd: (quantity / 1_000_000) * rate,
    billedCostUsd: (quantity / 1_000_000) * billedRate,
  };
}

function numberOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// A model, zero charge or arbitrary plan name is not proof of a subscription.
// Match known account/credential labels, never credential values.
const API_LABELS = new Set([
  "api", "api-key", "apikey", "api-usage", "pay-as-you-go", "payg", "anthropic-api-key", "openai-api-key",
  "gemini-api-key", "google-api-key", "api-key-helper", "apikeyhelper", "vertex-ai", "bedrock",
]);
const SUBSCRIPTION_LABELS = new Set([
  "subscription", "chatgptauthtokens", "plus", "pro", "pro-lite", "max", "max-5x", "max-20x", "team", "business",
  "enterprise", "edu", "ultra", "chatgpt", "chatgpt-plus", "chatgpt-pro", "claude-pro", "claude-max",
  "claudeai", "claude.ai", "claude-code-oauth-token", "google-ai-pro", "google-ai-ultra", "oauth-personal",
]);

export function resolveBillingMode(input: AdapterCostInput): BudgetBillingMode {
  if (input.billingMode) return input.billingMode;
  if (input.billedUsd != null && input.billedUsd > 0) return "api";
  const label = (value?: string | null) => value?.trim().toLowerCase().replace(/[ _]+/g, "-") ?? "";
  const auth = label(input.authMethod);
  const plan = label(input.usage?.planType);
  if (API_LABELS.has(auth) || API_LABELS.has(plan)) return "api";
  if (SUBSCRIPTION_LABELS.has(plan) || SUBSCRIPTION_LABELS.has(auth)) return "subscription";
  // These Pi provider ids identify account-backed routes, unlike openai/google.
  const provider = label(input.provider);
  const route = input.model?.includes("/") ? label(input.model.split("/")[0]) : "";
  if ([provider, route].some(id => id === "openai-codex" || id === "google-antigravity")) return "subscription";
  // Claude Code uses stored sign-in by default; agy ACP uses the interactive
  // Google sign-in. Do not apply this to generic Anthropic or Gemini clients.
  const adapter = label(input.adapterType);
  if (!plan && (!auth || auth === "none") &&
    ["claude-code", "claude-stream-json", "claude", "antigravity", "antigravity-acp"].includes(adapter)) {
    return "subscription";
  }
  return (input.reportedUsd ?? 0) > 0 ? "api" : "unknown";
}

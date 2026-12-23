import type { ProviderQuotaRead, ProviderQuotaReadWindow } from "@openscout/protocol";

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  anthropic: "Anthropic",
  openai: "OpenAI",
  codex: "Codex",
  cursor: "Cursor",
  github: "GitHub",
  grok: "Grok",
  kimi: "Kimi",
  minimax: "MiniMax",
};

/** CLI policy, not a claim that the runtime refreshed a provider. */
export const PROVIDER_QUOTA_STALE_AFTER_MS = 60 * 60_000;

export type ProviderQuotaPoolIdentity = {
  provider: string;
  accountId: string | null;
  userId: string | null;
  endpointId: string | null;
  sessionId: string | null;
  harness: string | null;
  transport: string | null;
};

export type ProviderUsageFreshness = {
  capturedAt: number | null;
  capturedAtIso: string | null;
  ageMs: number | null;
  label: string;
  stale: boolean;
};

export type ProviderUsageWindow = {
  /** Original account/endpoint/session facts, including provenance and capture age. */
  facts: ProviderQuotaReadWindow;
  label: string;
  usedPercent: number;
  percentRemaining: number;
  windowMs: number | null;
  resetAt: number | null;
  resetAtIso: string | null;
  resetAtLocal: string;
  resetIn: string;
  source: string;
  freshness: ProviderUsageFreshness;
};

export type ProviderUsageProvider = {
  poolId: string;
  identity: ProviderQuotaPoolIdentity;
  routingProviderId: string;
  id: string;
  label: string;
  plan: string | null;
  windows: ProviderUsageWindow[];
};

export type ProviderStatusLine = {
  provider: string;
  label: string;
  status: string;
  detail?: string;
};

export type ProviderUsageReport = {
  schema: "scout.provider-usage/v1";
  /** Where the figures came from: the Scout app's own read, or the runtime's passive observations. */
  origin?: "app" | "runtime";
  /** Providers the app reports without a quota window, such as a sign-in state. */
  statuses?: ProviderStatusLine[];
  availability: "available" | "stale" | "unknown";
  refresh: ProviderQuotaRead["refresh"];
  coverage: ProviderQuotaRead["coverage"];

  generatedAt: number;
  generatedAtIso: string;
  generatedAtLocal: string;
  providers: ProviderUsageProvider[];
};

export type ProviderUsageFormatOptions = {
  now?: number;
  locale?: string | string[];
  timeZone?: string;
};

export function providerLabel(id: string, label: string | null): string {
  const normalized = id.trim().toLowerCase();
  if (PROVIDER_LABELS[normalized]) return PROVIDER_LABELS[normalized]!;
  const source = label ?? id;
  return source
    .split(/[-_\s]+/u)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ") || "Unknown";
}

function routingProviderId(provider: string): string {
  return provider === "openai" ? "codex" : provider === "anthropic" ? "claude" : provider;
}

function formatLocalTimestamp(
  timestamp: number,
  now: number,
  options: ProviderUsageFormatOptions,
): string {
  const date = new Date(timestamp);
  const includeYear = date.getFullYear() !== new Date(now).getFullYear();
  return new Intl.DateTimeFormat(options.locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" as const } : {}),
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(date);
}

function formatRelativeTime(deltaMs: number): string {
  const past = deltaMs < 0;
  const absoluteMs = Math.abs(deltaMs);
  const minutes = Math.floor(absoluteMs / 60_000);
  let value: string;
  if (minutes < 1) {
    value = "less than 1m";
  } else if (minutes < 60) {
    value = `${minutes}m`;
  } else if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    value = remainder > 0 ? `${hours}h ${remainder}m` : `${hours}h`;
  } else {
    const days = Math.floor(minutes / (24 * 60));
    const hours = Math.floor((minutes % (24 * 60)) / 60);
    value = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  return past ? `${value} ago` : `in ${value}`;
}

function formatAge(ageMs: number): string {
  if (ageMs < 5_000) return "just now";
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1_000)}s ago`;
  if (ageMs < 60 * 60_000) return `${Math.floor(ageMs / 60_000)}m ago`;
  if (ageMs < 24 * 60 * 60_000) {
    const hours = Math.floor(ageMs / (60 * 60_000));
    const minutes = Math.floor((ageMs % (60 * 60_000)) / 60_000);
    return minutes > 0 ? `${hours}h ${minutes}m ago` : `${hours}h ago`;
  }
  const days = Math.floor(ageMs / (24 * 60 * 60_000));
  const hours = Math.floor((ageMs % (24 * 60 * 60_000)) / (60 * 60_000));
  return hours > 0 ? `${days}d ${hours}h ago` : `${days}d ago`;
}

function legacyWindowLabel(label: string | null): string {
  if (label === "weekly") return "7d";
  if (label === "req/h") return "1h";
  return label ?? "quota";
}

function roundPercent(percent: number): number {
  return Math.round(percent * 10) / 10;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function buildProviderUsageReport(
  payload: ProviderQuotaRead,
  options: ProviderUsageFormatOptions = {},
): ProviderUsageReport {
  if (payload.schema !== "scout.provider-quotas/v1" || !["available", "unknown"].includes(payload.availability)
    || !["unsupported", "not_requested"].includes(payload.refresh) || !Array.isArray(payload.windows)
    || !Number.isFinite(payload.generatedAt) || !Number.isFinite(new Date(payload.generatedAt).getTime())
    || typeof payload.coverage?.truncated !== "boolean" || !Number.isInteger(payload.coverage.endpointsScanned) || payload.coverage.endpointsScanned < 0
    || (payload.availability === "unknown") !== (payload.windows.length === 0)) throw new Error("provider_quotas_invalid_response");
  const now = finiteNumber(options.now) ?? Date.now();
  const pools = new Map<string, ProviderUsageProvider>();
  for (const facts of payload.windows) {
    // IDs are opaque: do not trim, case-fold, or infer an account from a provider.
    if (typeof facts.id !== "string" || !facts.id || typeof facts.provider !== "string" || !facts.provider || !Number.isFinite(facts.ageMs) || facts.ageMs < 0 || !Number.isFinite(facts.capturedAt)
      || !Number.isFinite(new Date(facts.capturedAt).getTime()) || facts.capturedAt > payload.generatedAt || ![facts.resetAt, facts.windowMs].every(value => value === undefined || Number.isFinite(value))
      || (facts.resetAt !== undefined && !Number.isFinite(new Date(facts.resetAt).getTime()))) throw new Error("provider_quotas_invalid_response");
    const identity: ProviderQuotaPoolIdentity = { provider: facts.provider, accountId: facts.accountId ?? null, userId: facts.userId ?? null,
      endpointId: facts.endpointId ?? null, sessionId: facts.sessionId ?? null, harness: facts.harness ?? null, transport: facts.transport ?? null };
    const poolId = JSON.stringify([identity.provider, identity.accountId, identity.userId, identity.endpointId, identity.sessionId, identity.harness, identity.transport, facts.planType ?? null, identity.accountId === null ? facts.id : null]);
    let pool = pools.get(poolId);
    if (!pool) {
      pool = { poolId, identity, id: facts.provider, routingProviderId: routingProviderId(facts.provider), label: providerLabel(facts.provider, null), plan: facts.planType ?? null, windows: [] };
      pools.set(poolId, pool);
    }
    const used = facts.usedPercent ?? (facts.percentRemaining !== undefined ? 100 - facts.percentRemaining
      : facts.used !== undefined && facts.limit !== undefined && facts.limit > 0 ? facts.used / facts.limit * 100 : NaN);
    if (!Number.isFinite(used) || used < 0 || used > 100 || (facts.percentRemaining !== undefined && (!Number.isFinite(facts.percentRemaining) || facts.percentRemaining < 0 || facts.percentRemaining > 100 || Math.abs(used + facts.percentRemaining - 100) > 0.2))) throw new Error("provider_quotas_invalid_response");
    const resetAt = facts.resetAt ?? null;
    // Receipt age is authoritative; waiting at the client can only age a fact.
    const ageMs = Math.max(facts.ageMs, payload.generatedAt - facts.capturedAt) + Math.max(0, now - payload.generatedAt);
    pool.windows.push({ facts, label: legacyWindowLabel(facts.label), usedPercent: roundPercent(used),
      percentRemaining: roundPercent(facts.percentRemaining ?? 100 - used), windowMs: facts.windowMs ?? null,
      resetAt, resetAtIso: resetAt === null ? null : new Date(resetAt).toISOString(), resetAtLocal: resetAt === null ? "unknown" : formatLocalTimestamp(resetAt, now, options),
      resetIn: resetAt === null ? "" : formatRelativeTime(resetAt - now), source: facts.observationSource,
      freshness: { capturedAt: facts.capturedAt, capturedAtIso: new Date(facts.capturedAt).toISOString(), ageMs, label: formatAge(ageMs),
        stale: ageMs > PROVIDER_QUOTA_STALE_AFTER_MS || (resetAt !== null && resetAt <= now) },
    });
  }
  const providers = [...pools.values()];
  return { schema: "scout.provider-usage/v1", generatedAt: payload.generatedAt, generatedAtIso: new Date(payload.generatedAt).toISOString(),
    generatedAtLocal: formatLocalTimestamp(payload.generatedAt, now, options), providers,
    availability: providers.length === 0 ? "unknown" : providers.every(pool => pool.windows.every(window => window.freshness.stale)) ? "stale" : "available",
    refresh: payload.refresh, coverage: payload.coverage,
  };
}

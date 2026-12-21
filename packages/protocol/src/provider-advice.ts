import {
  buildOrchestrationProviderMap,
  summarizeProviderPacing,
  type OrchestrationRoleId,
  type OrchestrationRoutingBias,
  type OrchestrationRuntimeRoute,
  type ProviderPacingSummary,
  type ProviderUsageForMapping,
  type QuotaAvailability,
  type QuotaPacingStatus,
  type QuotaTelemetryConfidence,
  type QuotaWindowPacing,
} from "./orchestration-provider-map.js";
import type { ScoutModelTaste } from "./model-taste.js";
import type { ScoutOwnedRuntimeCatalog } from "./runtime-catalog-contract.js";

/** Quiet advisory posture derived from availability, pacing, and freshness. */
export type ProviderPosture = "expansive" | "steady" | "surgical" | "conserve";

export type ProviderSelfResolution = "resolved" | "unresolved" | "ambiguous";
export type ProviderAdviceRecommendation = "stay" | "delegate" | "insufficient_evidence";
export type ProviderQuotaWatchStatus = "active" | "fired" | "cancelled" | "expired" | "suspended";

export type ProviderPoolObservation = {
  poolId: string;
  providerId: string;
  routingProviderId: string;
  label: string;
  plan: string | null;
  accountId: string | null;
  endpointId: string | null;
  harness: string | null;
  windows: ProviderUsageForMapping["providers"][number]["windows"];
};

export type ProviderExecutionIdentity = {
  sessionId?: string | null;
  harness?: string | null;
  providerId?: string | null;
  model?: string | null;
  accountId?: string | null;
  endpointId?: string | null;
};

export type ProviderPostureSummary = {
  posture: ProviderPosture | null;
  confidence: QuotaTelemetryConfidence;
  summary: string;
};

export type ProviderSelfBalance = {
  resolution: ProviderSelfResolution;
  reason: string;
  harness: string | null;
  providerId: string | null;
  poolId: string | null;
  accountId: string | null;
  availability: QuotaAvailability;
  pacing: QuotaPacingStatus;
  confidence: QuotaTelemetryConfidence;
  posture: ProviderPosture | null;
  postureSummary: string;
  bindingWindow: string | null;
  minimumRemainingPercent: number | null;
  nextResetAt: number | null;
  nextResetIn: string;
  windows: QuotaWindowPacing[];
};

export type ProviderPeerHeadroom = {
  providerId: string;
  label: string;
  availability: QuotaAvailability;
  pacing: QuotaPacingStatus;
  confidence: QuotaTelemetryConfidence;
  posture: ProviderPosture | null;
  bindingWindow: string | null;
  minimumRemainingPercent: number | null;
  nextResetIn: string;
  /** True only when the peer is a different routing provider or distinct known account. */
  independentCapacityProven: boolean;
};

export type ProviderQuotaWatch = {
  id: string;
  ownerSessionId: string | null;
  scope: "self" | { providerId: string };
  providerId: string;
  resolvedPoolId: string | null;
  accountId: string | null;
  when: { remainingBelow: number; remainingAtLeast?: never }
    | { remainingAtLeast: number; remainingBelow?: never; windows: string[] };
  delivery: "next_safe_boundary";
  note: string;
  status: ProviderQuotaWatchStatus;
  createdAt: number;
  expiresAt: number;
  lastObservedAt: number | null;
  firedAt: number | null;
  firedCycleKey: string | null;
};

export type ProviderQuotaWatchCallbackPayload = {
  schema: "scout.quota-watch-callback/v1";
  /** Explicitly agent-authored strategy note, never an operator instruction. */
  origin: "agent_quota_watch";
  watchId: string;
  ownerSessionId: string | null;
  providerId: string;
  poolId: string | null;
  cycleKey: string;
  thresholdRemainingBelow?: number;
  thresholdRemainingAtLeast?: number;
  observedRemainingPercent: number;
  bindingWindow: string;
  resetIn: string;
  posture: ProviderPosture | null;
  quotedNote: string;
  peerHeadroom: ProviderPeerHeadroom[];
  triggeredAt: number;
};

export type ProviderQuotaWatchEvaluation =
  | {
      kind: "trigger";
      cycleKey: string;
      observedRemainingPercent: number;
      bindingWindow: string;
      payload: ProviderQuotaWatchCallbackPayload;
    }
  | {
      kind: "pending" | "already_fired" | "expired" | "stale_or_unknown" | "inactive" | "suspended_account_mismatch";
      reason: string;
      observedRemainingPercent?: number | null;
      bindingWindow?: string | null;
    };

export type ProvidersStatusSnapshot = {
  schema: "scout.providers-status/v1";
  generatedAt: number;
  self: ProviderSelfBalance;
  peers: ProviderPeerHeadroom[];
  watches: ProviderQuotaWatch[];
};

export type ProviderRouteAdvice = {
  schema: "scout.provider-advice/v1";
  role: OrchestrationRoleId;
  bias: OrchestrationRoutingBias;
  recommendation: ProviderAdviceRecommendation;
  rationale: string;
  selfScore: number | null;
  bestAlternative: {
    label: string;
    route: OrchestrationRuntimeRoute;
    score: number;
    fit: number;
    availability: QuotaAvailability;
    posture: ProviderPosture | null;
    rationale: string;
  } | null;
  scoreDelta: number | null;
  posture: ProviderPosture | null;
  confidence: QuotaTelemetryConfidence;
};

/** Context-transfer hurdle: do not recommend switching unless a peer meaningfully wins or self is constrained. */
export const MIN_DELEGATION_SCORE_DELTA = 8;
/** Five-minute reset bucket matches quota-events drift tolerance. */
const RESET_BUCKET_MS = 5 * 60_000;
const STALE_WINDOW_AGE_MS = 60 * 60_000;

const HARNESS_TO_PROVIDER: Record<string, string> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  openai: "codex",
  anthropic: "claude",
  kimi: "kimi",
  grok: "grok",
  "grok-acp": "grok",
  minimax: "minimax",
};

export function normalizeRoutingProvider(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  return HARNESS_TO_PROVIDER[normalized] ?? normalized;
}

/**
 * Derive a quiet 4-level spending posture from existing availability, pacing,
 * and telemetry confidence. Unknown/stale stays null (never a spending posture).
 */
export function deriveProviderPosture(
  summary: Pick<ProviderPacingSummary, "availability" | "pacing" | "confidence" | "minimumRemainingPercent" | "bindingWindow" | "nextResetIn">,
): ProviderPostureSummary {
  if (summary.confidence !== "fresh" || summary.availability === "unknown") {
    return {
      posture: null,
      confidence: summary.confidence,
      summary: summary.confidence === "stale"
        ? "Quota telemetry is stale; treat balance as unverified."
        : "No fresh quota observation for this pool; unknown is not zero.",
    };
  }
  const rem = summary.minimumRemainingPercent !== null ? `${Math.round(summary.minimumRemainingPercent)}% left` : "unknown remaining";
  const win = summary.bindingWindow ? ` (${summary.bindingWindow}, resets ${summary.nextResetIn})` : "";
  if (summary.availability === "constrained") {
    return {
      posture: "conserve",
      confidence: "fresh",
      summary: `Conserve: ${rem}${win}. Finish essentials cleanly and consider handing off follow-ons.`,
    };
  }
  if (summary.availability === "guarded" || summary.pacing === "ahead") {
    return {
      posture: "surgical",
      confidence: "fresh",
      summary: `Surgical: ${rem}${win}. Stay on the critical path and skip speculative sweeps.`,
    };
  }
  if (summary.availability === "abundant" || summary.pacing === "underused") {
    return {
      posture: "expansive",
      confidence: "fresh",
      summary: `Expansive: ${rem}${win}. Deeper exploration and independent verification are reasonable when proportionate.`,
    };
  }
  return {
    posture: "steady",
    confidence: "fresh",
    summary: `Steady: ${rem}${win}. Proceed normally.`,
  };
}

function summarizePool(pool: ProviderPoolObservation, now: number): ProviderPacingSummary {
  return summarizeProviderPacing(
    {
      id: pool.routingProviderId,
      label: pool.label,
      plan: pool.plan,
      windows: pool.windows,
    },
    now,
  );
}

function resolveSelfPool(
  pools: readonly ProviderPoolObservation[],
  identity: ProviderExecutionIdentity,
): { resolution: ProviderSelfResolution; pool: ProviderPoolObservation | null; providerId: string | null; reason: string } {
  const providerId = normalizeRoutingProvider(identity.providerId ?? identity.harness);
  if (!providerId) {
    return {
      resolution: "unresolved",
      pool: null,
      providerId: null,
      reason: "Execution harness/provider is not identified in the current session context.",
    };
  }
  const matchingProvider = pools.filter((pool) => normalizeRoutingProvider(pool.routingProviderId) === providerId);
  if (matchingProvider.length === 0) {
    return {
      resolution: "unresolved",
      pool: null,
      providerId,
      reason: `No observed quota pool for ${providerId}.`,
    };
  }
  if (identity.accountId) {
    const byAccount = matchingProvider.filter((pool) => pool.accountId === identity.accountId);
    if (byAccount.length === 1) {
      return { resolution: "resolved", pool: byAccount[0]!, providerId, reason: "Matched execution provider and account." };
    }
    if (byAccount.length > 1) {
      return { resolution: "ambiguous", pool: null, providerId, reason: `Multiple observed pools match ${providerId} account ${identity.accountId}.` };
    }
  }
  if (identity.endpointId) {
    const byEndpoint = matchingProvider.filter((pool) => pool.endpointId === identity.endpointId);
    if (byEndpoint.length === 1) {
      return { resolution: "resolved", pool: byEndpoint[0]!, providerId, reason: "Matched execution provider and endpoint." };
    }
  }
  if (matchingProvider.length === 1) {
    return { resolution: "resolved", pool: matchingProvider[0]!, providerId, reason: `Matched sole observed pool for ${providerId}.` };
  }
  return {
    resolution: "ambiguous",
    pool: null,
    providerId,
    reason: `Multiple observed pools exist for ${providerId}; refusing to guess which account this session consumes.`,
  };
}

export function buildProvidersStatus(input: {
  pools: readonly ProviderPoolObservation[];
  identity: ProviderExecutionIdentity;
  watches?: readonly ProviderQuotaWatch[];
  now?: number;
}): ProvidersStatusSnapshot {
  const now = input.now ?? Date.now();
  const selfMatch = resolveSelfPool(input.pools, input.identity);
  const selfSummary = selfMatch.pool ? summarizePool(selfMatch.pool, now) : null;
  const selfPosture = selfSummary
    ? deriveProviderPosture(selfSummary)
    : { posture: null, confidence: "unknown" as const, summary: selfMatch.reason };

  const self: ProviderSelfBalance = {
    resolution: selfMatch.resolution,
    reason: selfMatch.reason,
    harness: input.identity.harness?.trim() || null,
    providerId: selfMatch.providerId,
    poolId: selfMatch.pool?.poolId ?? null,
    accountId: selfMatch.pool?.accountId ?? input.identity.accountId ?? null,
    availability: selfSummary?.availability ?? "unknown",
    pacing: selfSummary?.pacing ?? "unknown",
    confidence: selfPosture.confidence,
    posture: selfPosture.posture,
    postureSummary: selfPosture.summary,
    bindingWindow: selfSummary?.bindingWindow ?? null,
    minimumRemainingPercent: selfSummary?.minimumRemainingPercent ?? null,
    nextResetAt: selfSummary?.nextResetAt ?? null,
    nextResetIn: selfSummary?.nextResetIn ?? "unknown",
    windows: selfSummary?.windows ?? [],
  };

  // Group peer pools by routingProviderId; mark ambiguous multi-pool peers as unknown rather than averaging.
  const poolsByProvider = new Map<string, ProviderPoolObservation[]>();
  for (const pool of input.pools) {
    const key = normalizeRoutingProvider(pool.routingProviderId) ?? pool.routingProviderId;
    if (selfMatch.pool && pool.poolId === selfMatch.pool.poolId) continue;
    if (selfMatch.providerId && key === selfMatch.providerId) continue;
    const list = poolsByProvider.get(key) ?? [];
    list.push(pool);
    poolsByProvider.set(key, list);
  }

  const peers: ProviderPeerHeadroom[] = [];
  for (const [providerId, group] of poolsByProvider) {
    if (group.length > 1) {
      peers.push({
        providerId,
        label: group[0]!.label,
        availability: "unknown",
        pacing: "unknown",
        confidence: "unknown",
        posture: null,
        bindingWindow: null,
        minimumRemainingPercent: null,
        nextResetIn: "unknown",
        independentCapacityProven: false,
      });
      continue;
    }
    const pool = group[0]!;
    const summary = summarizePool(pool, now);
    const derived = deriveProviderPosture(summary);
    const independent = Boolean(
      selfMatch.providerId && providerId !== selfMatch.providerId,
    );
    peers.push({
      providerId,
      label: pool.label,
      availability: summary.availability,
      pacing: summary.pacing,
      confidence: derived.confidence,
      posture: derived.posture,
      bindingWindow: summary.bindingWindow,
      minimumRemainingPercent: summary.minimumRemainingPercent,
      nextResetIn: summary.nextResetIn,
      independentCapacityProven: independent,
    });
  }

  return {
    schema: "scout.providers-status/v1",
    generatedAt: now,
    self,
    peers: peers.sort((a, b) => (b.minimumRemainingPercent ?? -1) - (a.minimumRemainingPercent ?? -1) || a.providerId.localeCompare(b.providerId)),
    watches: [...(input.watches ?? [])],
  };
}

export function adviseProviderRoute(input: {
  pools: readonly ProviderPoolObservation[];
  identity: ProviderExecutionIdentity;
  role: OrchestrationRoleId;
  bias?: OrchestrationRoutingBias;
  now?: number;
  taste?: ScoutModelTaste;
  catalog?: ScoutOwnedRuntimeCatalog;
}): ProviderRouteAdvice {
  const now = input.now ?? Date.now();
  const bias = input.bias ?? "balanced";
  const status = buildProvidersStatus({ pools: input.pools, identity: input.identity, now });

  // Build deduplicated single-pool provider view for the mapper (multi-pool providers stay excluded).
  const byProvider = new Map<string, ProviderPoolObservation[]>();
  for (const pool of input.pools) {
    const key = normalizeRoutingProvider(pool.routingProviderId) ?? pool.routingProviderId;
    const list = byProvider.get(key) ?? [];
    list.push(pool);
    byProvider.set(key, list);
  }
  const uniqueProviders: ProviderUsageForMapping["providers"] = [];
  for (const [key, list] of byProvider) {
    if (list.length !== 1) continue;
    const pool = list[0]!;
    uniqueProviders.push({
      id: key,
      label: pool.label,
      plan: pool.plan,
      windows: pool.windows,
    });
  }

  if (uniqueProviders.length === 0) {
    return {
      schema: "scout.provider-advice/v1",
      role: input.role,
      bias,
      recommendation: "insufficient_evidence",
      rationale: "No unambiguous observed provider pools are available to score routes.",
      selfScore: null,
      bestAlternative: null,
      scoreDelta: null,
      posture: status.self.posture,
      confidence: status.self.confidence,
    };
  }

  const map = buildOrchestrationProviderMap(
    {
      generatedAt: now,
      generatedAtLocal: new Date(now).toISOString(),
      providers: uniqueProviders,
    },
    { now, role: input.role, bias, taste: input.taste, catalog: input.catalog },
  );
  const assignment = map.assignments.find((entry) => entry.role === input.role);
  if (!assignment) {
    return {
      schema: "scout.provider-advice/v1",
      role: input.role,
      bias,
      recommendation: "insufficient_evidence",
      rationale: `No candidate runtimes resolved for role ${input.role}.`,
      selfScore: null,
      bestAlternative: null,
      scoreDelta: null,
      posture: status.self.posture,
      confidence: status.self.confidence,
    };
  }

  const allCandidates = [
    {
      label: assignment.modelLabel,
      route: assignment.route,
      score: assignment.score,
      fit: assignment.fit,
      quota: assignment.quota,
      rationale: assignment.taskRationale,
    },
    ...assignment.alternatives.map((alt) => ({
      label: alt.label,
      route: alt.route,
      score: alt.score,
      fit: alt.fit,
      quota: alt.quota,
      rationale: alt.taskRationale,
    })),
  ];

  const selfProvider = status.self.providerId;
  const selfCandidate = selfProvider
    ? allCandidates.find((c) => normalizeRoutingProvider(c.route.providerId) === selfProvider) ?? null
    : null;
  const bestPeer = allCandidates.find(
    (c) => !selfProvider || normalizeRoutingProvider(c.route.providerId) !== selfProvider,
  ) ?? null;

  if (!selfProvider || status.self.resolution === "ambiguous") {
    return {
      schema: "scout.provider-advice/v1",
      role: input.role,
      bias,
      recommendation: "insufficient_evidence",
      rationale: status.self.reason,
      selfScore: null,
      bestAlternative: bestPeer ? {
        label: bestPeer.label,
        route: bestPeer.route,
        score: bestPeer.score,
        fit: bestPeer.fit,
        availability: bestPeer.quota.availability,
        posture: deriveProviderPosture(bestPeer.quota).posture,
        rationale: bestPeer.rationale,
      } : null,
      scoreDelta: null,
      posture: status.self.posture,
      confidence: status.self.confidence,
    };
  }

  if (status.self.confidence !== "fresh") {
    return {
      schema: "scout.provider-advice/v1",
      role: input.role,
      bias,
      recommendation: "insufficient_evidence",
      rationale: `${status.self.postureSummary} Keep local context unless you explicitly want a second model.`,
      selfScore: selfCandidate?.score ?? null,
      bestAlternative: bestPeer ? {
        label: bestPeer.label,
        route: bestPeer.route,
        score: bestPeer.score,
        fit: bestPeer.fit,
        availability: bestPeer.quota.availability,
        posture: deriveProviderPosture(bestPeer.quota).posture,
        rationale: bestPeer.rationale,
      } : null,
      scoreDelta: selfCandidate && bestPeer ? bestPeer.score - selfCandidate.score : null,
      posture: status.self.posture,
      confidence: status.self.confidence,
    };
  }

  const selfScore = selfCandidate?.score ?? null;
  const peerPosture = bestPeer ? deriveProviderPosture(bestPeer.quota) : null;
  const scoreDelta = selfScore !== null && bestPeer ? bestPeer.score - selfScore : null;
  const peerHasFreshHeadroom = Boolean(
    bestPeer
    && bestPeer.quota.confidence === "fresh"
    && (bestPeer.quota.availability === "abundant" || bestPeer.quota.availability === "available"),
  );
  const shouldDelegate = Boolean(
    bestPeer
    && peerHasFreshHeadroom
    && (
      status.self.posture === "conserve"
      || (scoreDelta !== null && scoreDelta >= MIN_DELEGATION_SCORE_DELTA)
    ),
  );

  return {
    schema: "scout.provider-advice/v1",
    role: input.role,
    bias,
    recommendation: shouldDelegate ? "delegate" : "stay",
    rationale: shouldDelegate && bestPeer
      ? `${bestPeer.label} scores ${bestPeer.score}${selfScore !== null ? ` vs. ${selfScore}` : ""} for ${assignment.roleLabel} with ${bestPeer.quota.availability} headroom (${bestPeer.quota.minimumRemainingPercent !== null ? `${Math.round(bestPeer.quota.minimumRemainingPercent)}% left` : "fresh"}), justifying context transfer.`
      : `Stay local (${status.self.posture ?? "steady"}): keeping local context beats switching for ${assignment.roleLabel}.`,
    selfScore,
    bestAlternative: bestPeer ? {
      label: bestPeer.label,
      route: bestPeer.route,
      score: bestPeer.score,
      fit: bestPeer.fit,
      availability: bestPeer.quota.availability,
      posture: peerPosture?.posture ?? null,
      rationale: bestPeer.rationale,
    } : null,
    scoreDelta,
    posture: status.self.posture,
    confidence: status.self.confidence,
  };
}

/** Deterministic cycle idempotency key so restarts/duplicate readings never re-fire. */
export function buildQuotaWatchCycleKey(input: {
  watchId: string;
  poolId: string | null;
  providerId: string;
  windowLabel: string;
  resetAt: number | null;
}): string {
  const bucket = input.resetAt !== null && Number.isFinite(input.resetAt)
    ? String(Math.round(input.resetAt / RESET_BUCKET_MS) * RESET_BUCKET_MS)
    : "no-reset";
  return `${input.watchId}:${input.poolId ?? input.providerId}:${input.windowLabel}:${bucket}`;
}

/**
 * Evaluate a single one-shot guardrail watch against current observed pools.
 * Never fires on stale/unknown telemetry or after an account mismatch.
 */
export function evaluateQuotaWatch(input: {
  watch: ProviderQuotaWatch;
  pools: readonly ProviderPoolObservation[];
  identity?: ProviderExecutionIdentity;
  now?: number;
}): ProviderQuotaWatchEvaluation {
  const now = input.now ?? Date.now();
  const { watch } = input;

  if (watch.status === "fired") {
    return { kind: "already_fired", reason: "Watch already fired." };
  }
  if (watch.status !== "active") {
    return { kind: "inactive", reason: `Watch is ${watch.status}.` };
  }
  if (now >= watch.expiresAt) {
    return { kind: "expired", reason: "Watch expired before crossing threshold." };
  }

  const targetPool = watch.resolvedPoolId
    ? input.pools.find((pool) => pool.poolId === watch.resolvedPoolId) ?? null
    : (() => {
        const matches = input.pools.filter(
          (pool) => normalizeRoutingProvider(pool.routingProviderId) === normalizeRoutingProvider(watch.providerId),
        );
        return matches.length === 1 ? matches[0]! : null;
      })();

  if (!targetPool) {
    return { kind: "stale_or_unknown", reason: `No unambiguous observation available for ${watch.providerId}.` };
  }
  if (watch.accountId && targetPool.accountId && watch.accountId !== targetPool.accountId) {
    return {
      kind: "suspended_account_mismatch",
      reason: `Observed account (${targetPool.accountId}) changed from watched account (${watch.accountId}).`,
    };
  }

  const summary = summarizePool(targetPool, now);
  const freshWindows = summary.windows.filter((window) => {
    if (window.confidence !== "fresh") return false;
    if (window.resetAt !== null && window.resetAt <= now) return false;
    return true;
  });

  // Also check raw window age strictly so expired/stale readings never fire.
  const freshRawLabels = new Set(
    targetPool.windows
      .filter((w) => w.freshness.ageMs !== null && w.freshness.ageMs >= 0 && w.freshness.ageMs <= STALE_WINDOW_AGE_MS && (w.resetAt === null || w.resetAt > now))
      .map((w) => w.label),
  );
  const eligible = freshWindows.filter((w) => freshRawLabels.has(w.label));
  if (eligible.length === 0) {
    return { kind: "stale_or_unknown", reason: "No fresh, unexpired quota window is available for this pool." };
  }

  const recovery = watch.when.remainingAtLeast;
  if (watch.when.remainingAtLeast !== undefined) {
    // A narrow or stale sample must never turn a missing bottleneck into spare capacity.
    const labels = new Set(eligible.map(w => w.label));
    if (targetPool.accountId !== watch.accountId || eligible.length !== targetPool.windows.length
      || labels.size !== eligible.length || watch.when.windows.some(label => !labels.has(label))
      || eligible.some(w => !Number.isFinite(w.percentRemaining))) {
      return { kind: "stale_or_unknown", reason: "Recovery requires fresh evidence for all watched windows on the same account." };
    }
  }

  // Evaluate every individual window; pick the tightest (lowest remaining).
  const binding = [...eligible].sort((a, b) => a.percentRemaining - b.percentRemaining)[0]!;
  if (recovery !== undefined ? binding.percentRemaining < recovery : binding.percentRemaining > watch.when.remainingBelow!) {
    return {
      kind: "pending",
      reason: `${binding.label} is at ${Math.round(binding.percentRemaining)}% remaining (threshold ${recovery !== undefined ? ">=" : "<="} ${recovery ?? watch.when.remainingBelow}%).`,
      observedRemainingPercent: binding.percentRemaining,
      bindingWindow: binding.label,
    };
  }

  const cycleKey = buildQuotaWatchCycleKey({
    watchId: watch.id,
    poolId: targetPool.poolId,
    providerId: watch.providerId,
    windowLabel: binding.label,
    resetAt: binding.resetAt,
  });
  if (watch.firedCycleKey === cycleKey) {
    return { kind: "already_fired", reason: "Watch already fired for this window cycle." };
  }

  const status = buildProvidersStatus({
    pools: input.pools,
    identity: input.identity ?? { providerId: watch.providerId, accountId: watch.accountId },
    now,
  });
  const derived = deriveProviderPosture(summary);
  return {
    kind: "trigger",
    cycleKey,
    observedRemainingPercent: binding.percentRemaining,
    bindingWindow: binding.label,
    payload: {
      schema: "scout.quota-watch-callback/v1",
      origin: "agent_quota_watch",
      watchId: watch.id,
      ownerSessionId: watch.ownerSessionId,
      providerId: watch.providerId,
      poolId: targetPool.poolId,
      cycleKey,
      ...(recovery !== undefined ? { thresholdRemainingAtLeast: recovery } : { thresholdRemainingBelow: watch.when.remainingBelow }),
      observedRemainingPercent: binding.percentRemaining,
      bindingWindow: binding.label,
      resetIn: binding.resetIn,
      posture: derived.posture,
      quotedNote: watch.note,
      peerHeadroom: status.peers,
      triggeredAt: now,
    },
  };
}

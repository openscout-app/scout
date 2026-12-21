import {
  adviseProviderRoute,
  buildProvidersStatus,
  isOrchestrationRoleId,
  normalizeRoutingProvider,
  ORCHESTRATION_ROLE_IDS,
  type OrchestrationRoleId,
  type OrchestrationRoutingBias,
  type ProviderExecutionIdentity,
  type ProviderPoolObservation,
  type ProviderQuotaWatch,
  type ProviderQuotaWatchCallbackPayload,
  type ProviderRouteAdvice,
  type ProvidersStatusSnapshot,
} from "@openscout/protocol";
import {
  cancelQuotaWatch,
  detectCodingAgentHost,
  detectRexBlockHarness,
  evaluateStoredQuotaWatches,
  listQuotaWatches,
  registerQuotaWatch,
} from "@openscout/runtime";

import type { ProviderUsageReport } from "../cli/commands/providers.ts";

export type ProvidersActionInput = {
  role?: OrchestrationRoleId;
  bias?: OrchestrationRoutingBias;
  refresh?: boolean;
  watch?: {
    remainingBelow?: number;
    remainingAtLeast?: number;
    note: string;
    ttlMinutes?: number;
  };
  unwatch?: string;
};

export type ProvidersActionResult = {
  schema: "scout.providers-action/v1";
  status: ProvidersStatusSnapshot;
  advice?: ProviderRouteAdvice;
  watch?: {
    registered: boolean;
    watch?: ProviderQuotaWatch;
    immediateBreach?: ProviderQuotaWatchCallbackPayload | null;
    error?: string;
  };
  unwatch?: {
    cancelled: boolean;
    watch: ProviderQuotaWatch | null;
    reason?: string;
  };
  triggeredWatches?: ProviderQuotaWatchCallbackPayload[];
};

export type ProvidersServiceDependencies = {
  /** Named-host reads must not consume or expose this host's watches. */
  remoteObservation?: boolean;
  env: NodeJS.ProcessEnv;
  readUsage: (options: { refresh?: boolean }) => Promise<ProviderUsageReport>;
  now?: number;
  watchStorePath?: string;
  identity?: ProviderExecutionIdentity;
  onWatchFired?: (payload: ProviderQuotaWatchCallbackPayload) => void | Promise<void>;
};

/**
 * Convert a CLI ProviderUsageReport into protocol ProviderPoolObservations.
 * App reads report one gauge per provider with multiple windows; merge those
 * windows back into a single app pool per routing provider. Runtime reads keep
 * every account/endpoint/session pool strictly separate.
 */
export function providerPoolsFromUsageReport(report: ProviderUsageReport): ProviderPoolObservation[] {
  if (report.origin === "app") {
    const byProvider = new Map<string, ProviderPoolObservation>();
    for (const pool of report.providers) {
      const routingId = normalizeRoutingProvider(pool.routingProviderId) ?? pool.routingProviderId;
      const key = `${routingId}:${pool.plan ?? ""}`;
      let merged = byProvider.get(key);
      if (!merged) {
        merged = {
          poolId: `app:${routingId}`,
          providerId: pool.id,
          routingProviderId: routingId,
          label: pool.label,
          plan: pool.plan,
          accountId: pool.identity.accountId,
          endpointId: pool.identity.endpointId,
          harness: pool.identity.harness,
          windows: [],
        };
        byProvider.set(key, merged);
      }
      for (const window of pool.windows) {
        merged.windows.push({
          label: window.label,
          usedPercent: window.usedPercent,
          percentRemaining: window.percentRemaining,
          windowMs: window.windowMs,
          resetAt: window.resetAt,
          resetIn: window.resetIn,
          freshness: {
            ageMs: window.freshness.ageMs,
            label: window.freshness.label,
          },
        });
      }
    }
    return [...byProvider.values()];
  }

  return report.providers.map((pool) => ({
    poolId: pool.poolId,
    providerId: pool.id,
    routingProviderId: normalizeRoutingProvider(pool.routingProviderId) ?? pool.routingProviderId,
    label: pool.label,
    plan: pool.plan,
    accountId: pool.identity.accountId,
    endpointId: pool.identity.endpointId,
    harness: pool.identity.harness,
    windows: pool.windows.map((window) => ({
      label: window.label,
      usedPercent: window.usedPercent,
      percentRemaining: window.percentRemaining,
      windowMs: window.windowMs,
      resetAt: window.resetAt,
      resetIn: window.resetIn,
      freshness: {
        ageMs: window.freshness.ageMs,
        label: window.freshness.label,
      },
    })),
  }));
}

export async function resolveExecutionIdentity(
  env: NodeJS.ProcessEnv,
): Promise<ProviderExecutionIdentity> {
  const { OPENSCOUT_AGENT: _agent, OPENSCOUT_MANAGED_AGENT: _managed, ...harnessEnv } = env;
  let detectedHost = detectCodingAgentHost(harnessEnv) ?? detectCodingAgentHost(env);
  if ((!detectedHost || detectedHost.harness === "scout") && env.REX_BLOCK?.trim()) {
    const rexHost = await detectRexBlockHarness(env).catch(() => null);
    if (rexHost) detectedHost = rexHost;
  }

  const envHarness = env.OPENSCOUT_HARNESS?.trim()
    || (detectedHost && detectedHost.harness !== "scout" ? detectedHost.harness : null)
    || null;
  const envProvider = env.OPENSCOUT_PROVIDER?.trim()
    || normalizeRoutingProvider(envHarness)
    || null;
  const sessionId = env.OPENSCOUT_SESSION_ID?.trim()
    || env.CLAUDE_SESSION_ID?.trim()
    || env.CODEX_THREAD_ID?.trim()
    || env.OPENSCOUT_AGENT?.trim()
    || null;

  return {
    sessionId,
    harness: envHarness,
    providerId: envProvider,
    model: env.OPENSCOUT_MODEL?.trim() || null,
    accountId: env.OPENSCOUT_ACCOUNT_ID?.trim() || null,
    endpointId: env.OPENSCOUT_ENDPOINT_ID?.trim() || null,
  };
}

/**
 * Resolve an explicit session/thread identifier only — never falls back to
 * OPENSCOUT_AGENT, so an agent without an active session never reads watches
 * keyed by agent name.
 */
import { resolveExplicitSessionId } from "../lib/session-env.ts";
export { resolveExplicitSessionId };

export type PureProvidersSnapshotDeps = {
  env: NodeJS.ProcessEnv;
  readUsage: (options: { refresh?: boolean }) => Promise<ProviderUsageReport>;
  now?: number;
  watchStorePath?: string;
  identity?: ProviderExecutionIdentity;
};

/**
 * Pure read-only snapshot of provider quota balance, peer headroom, and active
 * session-scoped watches. Never refreshes provider telemetry, never evaluates
 * or mutates watches, never fires notifications, and never falls back to agent
 * name or other sessions' watches when the caller has no explicit sessionId.
 */
export async function readProvidersSnapshot(
  deps: PureProvidersSnapshotDeps,
): Promise<ProvidersStatusSnapshot> {
  const now = deps.now ?? Date.now();
  const baseIdentity = deps.identity ?? await resolveExecutionIdentity(deps.env);
  const explicitSessionId = deps.identity !== undefined
    ? (deps.identity.sessionId?.trim() || null)
    : resolveExplicitSessionId(deps.env);
  const identity: ProviderExecutionIdentity = {
    ...baseIdentity,
    sessionId: explicitSessionId,
  };
  const report = await deps.readUsage({ refresh: false });
  const pools = providerPoolsFromUsageReport(report);
  const activeWatches = explicitSessionId
    ? listQuotaWatches({
      filePath: deps.watchStorePath,
      ownerSessionId: explicitSessionId,
      activeOnly: true,
      now,
    })
    : [];

  return buildProvidersStatus({
    pools,
    identity,
    watches: activeWatches,
    now,
  });
}

/**
 * Pure read-only routing advice for a dispatch role based on current cached
 * observations. Never refreshes telemetry, evaluates watches, or notifies.
 */
export async function readProvidersAdvice(
  input: {
    role: OrchestrationRoleId;
    bias?: OrchestrationRoutingBias;
  },
  deps: PureProvidersSnapshotDeps,
): Promise<ProviderRouteAdvice> {
  if (!isOrchestrationRoleId(input.role)) {
    throw new Error(`Invalid role "${input.role}". Valid roles: ${ORCHESTRATION_ROLE_IDS.join(", ")}`);
  }
  const now = deps.now ?? Date.now();
  const identity = deps.identity ?? await resolveExecutionIdentity(deps.env);
  const report = await deps.readUsage({ refresh: false });
  const pools = providerPoolsFromUsageReport(report);
  return adviseProviderRoute({
    pools,
    identity,
    role: input.role,
    bias: input.bias ?? "balanced",
    now,
  });
}

export async function executeProvidersAction(
  input: ProvidersActionInput,
  deps: ProvidersServiceDependencies,
): Promise<ProvidersActionResult> {
  const now = deps.now ?? Date.now();
  const identity = deps.identity ?? await resolveExecutionIdentity(deps.env);
  const report = await deps.readUsage({ refresh: input.refresh ?? false });
  const pools = providerPoolsFromUsageReport(report);

  if (deps.remoteObservation && (input.watch || input.unwatch)) throw new Error("Quota watches are local-only.");
  // A cancellation must win over a simultaneous threshold crossing.
  let unwatchResult: ProvidersActionResult["unwatch"];
  if (input.unwatch) {
    unwatchResult = cancelQuotaWatch({
      id: input.unwatch,
      ownerSessionId: identity.sessionId ?? null,
      filePath: deps.watchStorePath,
    });
  }

  // Evaluate any existing watches for this session on every observation read.
  const evaluated = deps.remoteObservation ? { fired: [], active: [] } : await evaluateStoredQuotaWatches({
    pools,
    ownerSessionId: identity.sessionId ?? null,
    identity,
    now,
    filePath: deps.watchStorePath,
    onFire: deps.onWatchFired,
  });

  let watchResult: ProvidersActionResult["watch"];
  if (input.watch) {
    const currentStatus = buildProvidersStatus({
      pools,
      identity,
      watches: evaluated.active,
      now,
    });
    if (currentStatus.self.resolution !== "resolved" || !currentStatus.self.poolId) {
      watchResult = {
        registered: false,
        error: `Cannot register self-scoped watch: ${currentStatus.self.reason} (resolution: ${currentStatus.self.resolution}).`,
      };
    } else {
      const selfPool = pools.find((pool) => pool.poolId === currentStatus.self.poolId);
      if (!selfPool) {
        watchResult = {
          registered: false,
          error: "Resolved self pool was not found in current observations.",
        };
      } else {
        const registered = await registerQuotaWatch({
          ownerSessionId: identity.sessionId ?? null,
          pool: selfPool,
          pools,
          identity,
          remainingBelow: input.watch.remainingBelow,
          remainingAtLeast: input.watch.remainingAtLeast,
          note: input.watch.note,
          ttlMinutes: input.watch.ttlMinutes,
          now,
          filePath: deps.watchStorePath,
          onFire: deps.onWatchFired,
        });
        watchResult = {
          registered: true,
          watch: registered.watch,
          immediateBreach: registered.immediateBreach,
        };
      }
    }
  }

  const activeWatches = deps.remoteObservation ? [] : listQuotaWatches({
    filePath: deps.watchStorePath,
    ownerSessionId: identity.sessionId ?? null,
    activeOnly: true,
    now,
  });

  const status = buildProvidersStatus({
    pools,
    identity,
    watches: activeWatches,
    now,
  });

  let advice: ProviderRouteAdvice | undefined;
  if (input.role) {
    if (!isOrchestrationRoleId(input.role)) {
      throw new Error(`Invalid role "${input.role}". Valid roles: ${ORCHESTRATION_ROLE_IDS.join(", ")}`);
    }
    advice = adviseProviderRoute({
      pools,
      identity,
      role: input.role,
      bias: input.bias ?? "balanced",
      now,
    });
  }

  return {
    schema: "scout.providers-action/v1",
    status,
    ...(advice ? { advice } : {}),
    ...(watchResult ? { watch: watchResult } : {}),
    ...(unwatchResult ? { unwatch: unwatchResult } : {}),
    ...(evaluated.fired.length > 0 ? { triggeredWatches: evaluated.fired } : {}),
  };
}

export function renderProvidersActionText(result: ProvidersActionResult): string {
  const lines: string[] = [];
  const { self, peers, watches } = result.status;

  if (self.resolution === "resolved") {
    const rem = self.minimumRemainingPercent !== null
      ? `${Math.round(self.minimumRemainingPercent)}% remaining`
      : "unknown remaining";
    const win = self.bindingWindow ? ` (${self.bindingWindow}, resets ${self.nextResetIn || "unknown"})` : "";
    lines.push(
      `Self: ${self.providerId ?? "unknown"} · ${rem}${win} · posture: ${self.posture ?? "unknown"} (${self.confidence})`,
    );
    lines.push(`  ${self.postureSummary}`);
  } else {
    lines.push(`Self: ${self.resolution} — ${self.reason}`);
  }

  if (peers.length > 0) {
    lines.push("", "Peers:");
    for (const peer of peers) {
      const rem = peer.minimumRemainingPercent !== null
        ? `${Math.round(peer.minimumRemainingPercent)}% remaining`
        : "unknown";
      const win = peer.bindingWindow ? ` (${peer.bindingWindow}${peer.nextResetIn ? `, resets ${peer.nextResetIn}` : ""})` : "";
      lines.push(`  ${peer.label} · ${rem}${win} · ${peer.posture ?? peer.confidence}`);
    }
  }

  if (result.advice) {
    lines.push("", `Advice (${result.advice.role} · ${result.advice.bias} bias): ${result.advice.recommendation}`);
    lines.push(`  ${result.advice.rationale}`);
    if (result.advice.bestAlternative) {
      const alt = result.advice.bestAlternative;
      lines.push(`  Alternative: ${alt.label} (score ${alt.score.toFixed(1)}, posture ${alt.posture ?? "unknown"})`);
    }
  }

  if (result.watch) {
    lines.push("");
    if (result.watch.registered && result.watch.watch) {
      const w = result.watch.watch;
      lines.push(`Watch ${w.id}: ${w.status} (threshold ${w.when.remainingAtLeast !== undefined ? ">=" : "<="} ${w.when.remainingAtLeast ?? w.when.remainingBelow}% on ${w.providerId})`);
      if (result.watch.immediateBreach) {
        const b = result.watch.immediateBreach;
        lines.push(`  ${b.thresholdRemainingAtLeast !== undefined ? "CAPACITY AVAILABLE" : "IMMEDIATE BREACH"}: ${b.bindingWindow} is already at ${Math.round(b.observedRemainingPercent)}% remaining.`);
        lines.push(`  Note [${b.origin}]: "${b.quotedNote}"`);
      }
    } else {
      lines.push(`Watch failed: ${result.watch.error ?? "unknown error"}`);
    }
  }

  if (result.unwatch) {
    lines.push("");
    lines.push(result.unwatch.cancelled
      ? `Watch ${result.unwatch.watch?.id ?? ""} cancelled.`
      : `Unwatch: ${result.unwatch.reason ?? "not cancelled"}`);
  }

  if (result.triggeredWatches && result.triggeredWatches.length > 0) {
    lines.push("", "Triggered watches:");
    for (const event of result.triggeredWatches) {
      lines.push(`  ${event.watchId}: ${event.providerId} ${event.bindingWindow} at ${Math.round(event.observedRemainingPercent)}% (${event.thresholdRemainingAtLeast !== undefined ? ">=" : "<="} ${event.thresholdRemainingAtLeast ?? event.thresholdRemainingBelow}%)`);
      lines.push(`    Note [${event.origin}]: "${event.quotedNote}"`);
    }
  }

  if (watches.length > 0) {
    lines.push("", `Active watches (${watches.length}):`);
    for (const w of watches) {
      lines.push(`  ${w.id} · ${w.providerId} ${w.when.remainingAtLeast !== undefined ? ">=" : "<="} ${w.when.remainingAtLeast ?? w.when.remainingBelow}% · "${w.note}"`);
    }
  }

  return lines.join("\n");
}

import { describe, expect, test } from "bun:test";
import {
  adviseProviderRoute,
  buildProvidersStatus,
  deriveProviderPosture,
  evaluateQuotaWatch,
  type ProviderPoolObservation,
  type ProviderQuotaWatch,
} from "./provider-advice.js";

const NOW = Date.UTC(2026, 11, 11, 20, 0, 0);
const HOUR_MS = 60 * 60_000;

function makePool(overrides: Partial<ProviderPoolObservation> & {
  poolId: string;
  providerId: string;
  routingProviderId: string;
  label: string;
  remaining: number;
  ageMs?: number;
  resetOffsetMs?: number;
  windowLabel?: string;
}): ProviderPoolObservation {
  const remaining = overrides.remaining;
  const used = Math.max(0, Math.min(100, 100 - remaining));
  const ageMs = overrides.ageMs ?? 60_000;
  const resetAt = NOW + (overrides.resetOffsetMs ?? 3 * HOUR_MS);
  return {
    poolId: overrides.poolId,
    providerId: overrides.providerId,
    routingProviderId: overrides.routingProviderId,
    label: overrides.label,
    plan: overrides.plan ?? "Pro",
    accountId: overrides.accountId ?? `acct-${overrides.routingProviderId}`,
    endpointId: overrides.endpointId ?? `ep-${overrides.routingProviderId}`,
    harness: overrides.harness ?? overrides.routingProviderId,
    windows: overrides.windows ?? [
      {
        label: overrides.windowLabel ?? "5h",
        usedPercent: used,
        percentRemaining: remaining,
        windowMs: 5 * HOUR_MS,
        resetAt,
        resetIn: "3h",
        freshness: { ageMs, label: "1m ago" },
      },
    ],
  };
}

describe("deriveProviderPosture", () => {
  test("maps availability and pacing to 4 postures and keeps unknown/stale null", () => {
    expect(deriveProviderPosture({
      availability: "abundant", pacing: "on_track", confidence: "fresh",
      minimumRemainingPercent: 85, bindingWindow: "5h", nextResetIn: "3h",
    }).posture).toBe("expansive");

    expect(deriveProviderPosture({
      availability: "available", pacing: "on_track", confidence: "fresh",
      minimumRemainingPercent: 55, bindingWindow: "5h", nextResetIn: "3h",
    }).posture).toBe("steady");

    expect(deriveProviderPosture({
      availability: "guarded", pacing: "on_track", confidence: "fresh",
      minimumRemainingPercent: 28, bindingWindow: "5h", nextResetIn: "3h",
    }).posture).toBe("surgical");

    expect(deriveProviderPosture({
      availability: "constrained", pacing: "ahead", confidence: "fresh",
      minimumRemainingPercent: 9, bindingWindow: "5h", nextResetIn: "2h",
    }).posture).toBe("conserve");

    expect(deriveProviderPosture({
      availability: "abundant", pacing: "on_track", confidence: "stale",
      minimumRemainingPercent: 85, bindingWindow: "5h", nextResetIn: "3h",
    }).posture).toBeNull();

    expect(deriveProviderPosture({
      availability: "unknown", pacing: "unknown", confidence: "unknown",
      minimumRemainingPercent: null, bindingWindow: null, nextResetIn: "unknown",
    }).posture).toBeNull();
  });
});

describe("buildProvidersStatus", () => {
  test("resolves self honestly and separates peer headroom", () => {
    const pools = [
      makePool({ poolId: "p-claude", providerId: "anthropic", routingProviderId: "claude", label: "Claude", remaining: 24 }),
      makePool({ poolId: "p-codex", providerId: "openai", routingProviderId: "codex", label: "Codex", remaining: 91 }),
    ];
    const status = buildProvidersStatus({
      pools,
      identity: { harness: "claude", accountId: "acct-claude" },
      now: NOW,
    });
    expect(status.self.resolution).toBe("resolved");
    expect(status.self.providerId).toBe("claude");
    expect(status.self.posture).toBe("surgical");
    expect(status.peers).toHaveLength(1);
    expect(status.peers[0]?.providerId).toBe("codex");
    expect(status.peers[0]?.independentCapacityProven).toBe(true);
    expect(status.peers[0]?.posture).toBe("expansive");
  });

  test("refuses to guess when multiple pools exist for self without account match", () => {
    const pools = [
      makePool({ poolId: "p-claude-1", providerId: "anthropic", routingProviderId: "claude", label: "Claude A", accountId: "acct-a", remaining: 80 }),
      makePool({ poolId: "p-claude-2", providerId: "anthropic", routingProviderId: "claude", label: "Claude B", accountId: "acct-b", remaining: 15 }),
    ];
    const status = buildProvidersStatus({
      pools,
      identity: { harness: "claude" },
      now: NOW,
    });
    expect(status.self.resolution).toBe("ambiguous");
    expect(status.self.posture).toBeNull();
  });
});

describe("adviseProviderRoute", () => {
  test("recommends delegate when self is constrained and peer has fresh abundant headroom", () => {
    const pools = [
      makePool({ poolId: "p-claude", providerId: "anthropic", routingProviderId: "claude", label: "Claude", remaining: 8 }),
      makePool({ poolId: "p-codex", providerId: "openai", routingProviderId: "codex", label: "Codex", remaining: 92 }),
    ];
    const advice = adviseProviderRoute({
      pools,
      identity: { harness: "claude", accountId: "acct-claude" },
      role: "implementation",
      now: NOW,
    });
    expect(advice.recommendation).toBe("delegate");
    expect(advice.bestAlternative?.route.providerId).toBe("codex");
    expect(advice.posture).toBe("conserve");
  });

  test("returns insufficient_evidence when self telemetry is stale", () => {
    const pools = [
      makePool({ poolId: "p-claude", providerId: "anthropic", routingProviderId: "claude", label: "Claude", remaining: 12, ageMs: 3 * HOUR_MS }),
      makePool({ poolId: "p-codex", providerId: "openai", routingProviderId: "codex", label: "Codex", remaining: 90 }),
    ];
    const advice = adviseProviderRoute({
      pools,
      identity: { harness: "claude", accountId: "acct-claude" },
      role: "implementation",
      now: NOW,
    });
    expect(advice.recommendation).toBe("insufficient_evidence");
    expect(advice.confidence).toBe("stale");
  });
});

describe("evaluateQuotaWatch", () => {
  const baseWatch: ProviderQuotaWatch = {
    id: "qw-1",
    ownerSessionId: "sess-1",
    scope: "self",
    providerId: "claude",
    resolvedPoolId: "p-claude",
    accountId: "acct-claude",
    when: { remainingBelow: 25 },
    delivery: "next_safe_boundary",
    note: "Finish active edit and hand off remaining reviews.",
    status: "active",
    createdAt: NOW - 60_000,
    expiresAt: NOW + 4 * HOUR_MS,
    lastObservedAt: null,
    firedAt: null,
    firedCycleKey: null,
  };

  test("fires on the binding window even when a shorter window still has room", () => {
    const pools = [
      makePool({
        poolId: "p-claude",
        providerId: "anthropic",
        routingProviderId: "claude",
        label: "Claude",
        remaining: 80,
        windows: [
          {
            label: "5h",
            usedPercent: 20,
            percentRemaining: 80,
            windowMs: 5 * HOUR_MS,
            resetAt: NOW + 3 * HOUR_MS,
            resetIn: "3h",
            freshness: { ageMs: 30_000, label: "30s ago" },
          },
          {
            label: "7d",
            usedPercent: 82,
            percentRemaining: 18,
            windowMs: 7 * 24 * HOUR_MS,
            resetAt: NOW + 48 * HOUR_MS,
            resetIn: "2d",
            freshness: { ageMs: 30_000, label: "30s ago" },
          },
        ],
      }),
    ];
    const result = evaluateQuotaWatch({ watch: baseWatch, pools, now: NOW });
    expect(result.kind).toBe("trigger");
    if (result.kind === "trigger") {
      expect(result.bindingWindow).toBe("7d");
      expect(result.observedRemainingPercent).toBe(18);
      expect(result.payload.origin).toBe("agent_quota_watch");
      expect(result.payload.quotedNote).toBe(baseWatch.note);
    }
  });

  test("never fires on stale readings or account mismatch", () => {
    const stalePools = [
      makePool({ poolId: "p-claude", providerId: "anthropic", routingProviderId: "claude", label: "Claude", remaining: 10, ageMs: 2 * HOUR_MS }),
    ];
    expect(evaluateQuotaWatch({ watch: baseWatch, pools: stalePools, now: NOW }).kind).toBe("stale_or_unknown");

    const switchedPools = [
      makePool({ poolId: "p-claude", providerId: "anthropic", routingProviderId: "claude", label: "Claude", accountId: "acct-other", remaining: 10 }),
    ];
    expect(evaluateQuotaWatch({ watch: baseWatch, pools: switchedPools, now: NOW }).kind).toBe("suspended_account_mismatch");
  });

  test("does not re-fire for the same cycle key", () => {
    const pools = [
      makePool({ poolId: "p-claude", providerId: "anthropic", routingProviderId: "claude", label: "Claude", remaining: 20 }),
    ];
    const first = evaluateQuotaWatch({ watch: baseWatch, pools, now: NOW });
    expect(first.kind).toBe("trigger");
    if (first.kind === "trigger") {
      const second = evaluateQuotaWatch({
        watch: { ...baseWatch, firedCycleKey: first.cycleKey },
        pools,
        now: NOW + 10_000,
      });
      expect(second.kind).toBe("already_fired");
    }
  });
});

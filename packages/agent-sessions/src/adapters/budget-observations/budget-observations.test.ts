import { describe, expect, test } from "bun:test";

import { readAdapterBudgetObservations } from "../budget-observations.js";

describe("adapter budget observations", () => {
  test("reads Codex usage and provider-reported quota windows", () => {
    const capturedAt = 1_700_000_002_000;
    const observations = readAdapterBudgetObservations({
      id: "endpoint-codex",
      harness: "codex",
      transport: "codex_app_server",
      model: "gpt-5.4",
      sessionId: "codex-session",
      cwd: "/repo",
      providerMeta: {
        provider: "openai",
        usageTurnId: "previous-turn",
        observeUsage: {
          inputTokens: 1000,
          cacheReadInputTokens: 250,
          outputTokens: 80,
          totalTokens: 1080,
          planType: "plus",
        },
        observeQuota: {
          capturedAt,
          planType: "plus",
          windows: [
            {
              label: "5h",
              windowKind: "primary",
              usedPercent: 60,
            },
          ],
        },
      },
    }, capturedAt + 500);

    expect(observations.usage).toHaveLength(1);
    expect(observations.usage[0]?.source).toBe("provider_session_snapshot");
    expect(observations.usage[0]).toEqual(expect.objectContaining({
      provider: "openai",
      model: "gpt-5.4",
      sessionId: "codex-session",
      projectRoot: "/repo",
      metadata: expect.objectContaining({
        source: "codex.providerMeta.observeUsage",
        billingMode: "subscription",
      }),
    }));
    expect(observations.usage[0]?.estimate.billedTotalUsd).toBe(0);
    expect(observations.quotaWindows).toEqual([
      expect.objectContaining({
        source: "provider_reported",
        provider: "openai",
        label: "5h",
        windowKind: "primary",
        usedPercent: 60,
        percentRemaining: 40,
        capturedAt,
        metadata: expect.objectContaining({
          source: "codex.providerMeta.observeQuota",
        }),
      }),
    ]);
  });

  test("normalizes large legacy second quota timestamps", () => {
    const observations = readAdapterBudgetObservations({
      id: "endpoint-codex",
      harness: "codex",
      transport: "codex_app_server",
      model: "gpt-5.4",
      sessionId: "codex-session",
      providerMeta: {
        provider: "openai",
        observeQuota: {
          capturedAt: 99_999_999_999,
          planType: "plus",
          windows: [
            {
              label: "5h",
              resetAt: 99_999_999_998,
            },
          ],
        },
      },
    }, 2500);

    expect(observations.quotaWindows[0]).toEqual(expect.objectContaining({
      capturedAt: 99_999_999_999_000,
      resetAt: 99_999_999_998_000,
    }));
  });

  test("reads Claude Code usage without inventing quota windows", () => {
    const observations = readAdapterBudgetObservations({
      id: "endpoint-claude",
      harness: "claude",
      transport: "claude_stream_json",
      model: "claude-sonnet-4.5",
      sessionId: "claude-session",
      providerMeta: {
        observeUsage: {
          inputTokens: 12,
          outputTokens: 24,
          cacheReadInputTokens: 125,
          cacheCreationInputTokens: 60,
          webSearchRequests: 1,
        },
      },
    }, 3000);

    expect(observations.usage).toHaveLength(1);
    expect(observations.usage[0]).toEqual(expect.objectContaining({
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      sessionId: "claude-session",
      metadata: expect.objectContaining({
        source: "claude-code.providerMeta.observeUsage",
        billingMode: "subscription",
      }),
    }));
    expect(observations.usage[0]?.estimate.billedTotalUsd).toBe(0);
    expect(observations.quotaWindows).toHaveLength(0);
  });

  test("reads Claude Code provider-reported quota windows", () => {
    const capturedAt = 1_700_000_005_000;
    const observations = readAdapterBudgetObservations({
      id: "endpoint-claude",
      harness: "claude",
      transport: "claude_stream_json",
      model: "claude-sonnet-4.5",
      sessionId: "claude-session",
      providerMeta: {
        provider: "anthropic",
        observeQuota: {
          capturedAt,
          planType: "max",
          windows: [
            {
              label: "5h",
              windowKind: "primary",
              usedPercent: 25,
              resetAt: capturedAt + 1_000,
            },
            {
              label: "weekly",
              windowKind: "secondary",
              percentRemaining: 70,
              resetAt: capturedAt + 2_000,
            },
          ],
        },
      },
    }, capturedAt + 500);

    expect(observations.usage).toHaveLength(0);
    expect(observations.quotaWindows).toEqual([
      expect.objectContaining({
        source: "provider_reported",
        provider: "anthropic",
        label: "5h",
        windowKind: "primary",
        usedPercent: 25,
        percentRemaining: 75,
        capturedAt,
        metadata: expect.objectContaining({
          source: "claude-code.providerMeta.observeQuota",
        }),
      }),
      expect.objectContaining({
        source: "provider_reported",
        provider: "anthropic",
        label: "weekly",
        windowKind: "secondary",
        usedPercent: undefined,
        percentRemaining: 70,
        capturedAt,
        metadata: expect.objectContaining({
          source: "claude-code.providerMeta.observeQuota",
        }),
      }),
    ]);
  });

  test("meters ACP results and Pi steps without counting context capacity as tokens or estimates as spend", () => {
    for (const [harness, model, provider] of [
      ["opencode", "openai/gpt-5.6-sol#high", "openai"],
      ["antigravity", "gemini-3.1-pro-preview", "google"],
      ["kimi", "kimi-k3", "moonshot"], ["grok", "grok-4.7", "xai"],
      ["cursor", "claude-sonnet-4-6", "anthropic"], ["devin", "gpt-6-luna", "openai"],
    ]) {
      const input = { id: "endpoint", harness, model, transport: harness + "_acp" };
      const result = readAdapterBudgetObservations({
        ...input, providerMeta: { acp: { usageTurnId: "t", usage: {
          inputTokens: 100, outputTokens: 40, cachedInputTokens: 20, reasoningTokens: 30, costUsd: 0.01,
        } } },
      });
      expect(result.usage[0]).toMatchObject({
        provider, source: "provider_reported", turnId: "t", billedUsd: harness === "antigravity" ? 0 : 0.01,
        metadata: { billingMode: harness === "antigravity" ? "subscription" : "api" },
        usage: { totalTokens: 140, cacheReadInputTokens: 20, reasoningOutputTokens: 30 },
      });
      expect(result.usage[0]?.estimatedUsd).toBeGreaterThan(0);
      expect(readAdapterBudgetObservations({ ...input, providerMeta: { usage: { used: 100, size: 1000 } } }).usage).toEqual([]);
    }
    const pi = readAdapterBudgetObservations({
      id: "pi", harness: "pi", model: "gpt-6-luna", providerMeta: {
        usage: { input: 90, cacheRead: 9, cacheWrite: 1, output: 50 },
      },
    }).usage[0]!;
    expect(pi.usage.inputTokens).toBe(100);
    expect(pi.usage.totalTokens).toBe(150);
    expect(pi.estimatedUsd).toBeCloseTo(0.000035, 9);
    expect(pi.billedUsd).toBeUndefined();
  });

  test("separates account coverage, API credentials and missing signals across shared adapters", () => {
    for (const [harness, providerMeta, billingMode] of [
      ["codex", { observeQuota: { planType: "pro" } }, "subscription"],
      ["claude", { apiKeySource: "ANTHROPIC_API_KEY" }, "api"],
      ["claude", { planType: "Max" }, "subscription"],
      ["antigravity", { acp: { authMethodId: "oauth-personal" } }, "subscription"],
      ["antigravity", { acp: { authMethodId: "api-key" } }, "api"],
      ["pi", { observeRuntime: { modelProvider: "openai-codex" } }, "subscription"],
      ["pi", { provider: "openai" }, "unknown"],
      ["opencode", { planType: "plus", billingMode: "api" }, "api"],
      ["opencode", { billingMode: "unknown" }, "unknown"],
    ] as const) {
      const [event] = readAdapterBudgetObservations({
        id: harness, harness, model: "unlisted",
        providerMeta: { ...providerMeta, usage: { inputTokens: 100, outputTokens: 75, costUsd: 0 } },
      }).usage;
      expect(event, harness).toMatchObject({
        metadata: { billingMode }, estimatedUsd: null, usage: { totalTokens: 175 },
      });
      if (billingMode === "subscription") expect(event?.billedUsd).toBe(0);
    }
  });

  test("does not interpret unknown adapter metadata", () => {
    const observations = readAdapterBudgetObservations({
      id: "endpoint-unknown",
      harness: "worker",
      providerMeta: {
        observeUsage: {
          inputTokens: 1,
        },
      },
    }, 4000);

    expect(observations).toEqual({
      usage: [],
      quotaWindows: [],
    });
  });
});

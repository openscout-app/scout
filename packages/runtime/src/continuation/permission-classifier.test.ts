import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  clearClassifierCredential,
  maskApiKey,
  resolveClassifierEndpoint,
  saveClassifierCredential,
} from "./classifier-credentials.js";
import {
  PermissionClassifier,
  parseJevSystemOneResponse,
  type PermissionClassifierInput,
} from "./permission-classifier.js";

const sampleInput: PermissionClassifierInput = {
  harness: "claude",
  toolName: "Bash",
  command: "curl -s https://example.com/status",
  summary: "Check remote status",
  projectRoot: "/work/app",
  risk: "network",
  firstSeen: true,
};

describe("PermissionClassifier (pluggable BYOK decision APIs)", () => {
  test("Jev adapter calls TypeSafe /v1/systemone and escalates high judgment-call noul scores to hold", async () => {
    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const classifier = new PermissionClassifier({
      env: { TYPESAFE_API_KEY: "tsf_test_1234567890" },
      now: () => 500,
      fetchImpl: (async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          auth: headers.get("authorization"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({
          model: "jev-1.13.0",
          answers: {
            bucket: { type: "choice", choice: "reviewable", probabilities: { routine: 0.1, reviewable: 0.85, hold: 0.05 } },
            needs_operator_judgment: { type: "noul", noul: 0.82 },
          },
        });
      }) as typeof fetch,
    });

    const result = await classifier.classify(sampleInput, { provider: "jev" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(calls[0]!.auth).toBe("Bearer tsf_test_1234567890");
    expect(calls[0]!.body.model).toBe("jev-latest");
    expect((calls[0]!.body.questions as Record<string, unknown>).bucket).toBeDefined();
    expect(result).toMatchObject({
      provider: "jev",
      model: "jev-1.13.0",
      bucket: "hold",
      verdict: "hold",
      reason: "Looks like an operator judgment call",
    });
  });

  test("parseJevSystemOneResponse calibrates low-confidence routine/reviewable fail-closed", () => {
    const downgradedToReviewable = parseJevSystemOneResponse({
      model: "jev-latest",
      answers: {
        bucket: { type: "choice", choice: "routine", probabilities: { routine: 0.7 } },
        needs_operator_judgment: { type: "noul", noul: 0.1 },
      },
    }, { model: "jev-latest", latencyMs: 120 });
    expect(downgradedToReviewable?.bucket).toBe("reviewable");

    const downgradedToHold = parseJevSystemOneResponse({
      model: "jev-latest",
      answers: {
        bucket: { type: "choice", choice: "reviewable", probabilities: { reviewable: 0.55 } },
        needs_operator_judgment: { type: "noul", noul: 0.2 },
      },
    }, { model: "jev-latest", latencyMs: 120 });
    expect(downgradedToHold?.bucket).toBe("hold");
  });

  test("supports Anthropic Messages API, OpenAI-compatible providers, and keyless local Ollama", async () => {
    const urls: string[] = [];
    const classifier = new PermissionClassifier({
      env: {
        ANTHROPIC_API_KEY: "sk-ant-test-12345678",
        OPENAI_API_KEY: "sk-openai-test-12345678",
      },
      fetchImpl: (async (url, init) => {
        const href = String(url);
        urls.push(href);
        if (href.includes("anthropic.com")) {
          const headers = new Headers(init?.headers);
          expect(headers.get("x-api-key")).toBe("sk-ant-test-12345678");
          return Response.json({
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: '{"bucket":"reviewable","confidence":0.88,"reason":"novel network lookup"}' }],
          });
        }
        return Response.json({
          model: href.includes("11434") ? "llama3.2:3b" : "gpt-4o-mini",
          choices: [{ message: { content: '{"bucket":"routine","confidence":0.94,"reason":"read-only local check"}' } }],
        });
      }) as typeof fetch,
    });

    const claude = await classifier.classify(sampleInput, { provider: "anthropic" });
    expect(claude).toMatchObject({ provider: "anthropic", bucket: "reviewable", reason: "novel network lookup" });

    const openai = await classifier.classify(sampleInput, { provider: "openai" });
    expect(openai).toMatchObject({ provider: "openai", bucket: "routine", reason: "read-only local check" });

    // Local loopback Ollama requires no API key.
    const ollama = await classifier.classify(sampleInput, {
      provider: "custom",
      endpoint: "http://127.0.0.1:11434/v1/chat/completions",
      model: "llama3.2:3b",
    });
    expect(ollama).toMatchObject({ provider: "custom", model: "llama3.2:3b", bucket: "routine" });
    expect(urls).toEqual([
      "https://api.anthropic.com/v1/messages",
      "https://api.openai.com/v1/chat/completions",
      "http://127.0.0.1:11434/v1/chat/completions",
    ]);
  });

  test("auto priority picks first configured provider and local credentials stay 0600 and masked", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-classifier-creds-"));
    try {
      const credsPath = join(dir, "classifier-credentials.json");
      const policyPath = join(dir, "continuation-policy.json");
      saveClassifierCredential("xai", "xai_secret_value_9999", credsPath);
      expect(statSync(credsPath).mode & 0o777).toBe(0o600);

      const classifier = new PermissionClassifier({ policyPath, credentialsPath: credsPath, env: {} });
      const status = classifier.status();
      expect(status.resolvedProvider).toBe("xai");
      const xaiStatus = status.providers.find((p) => p.id === "xai")!;
      expect(xaiStatus.configured).toBe(true);
      expect(xaiStatus.keySource).toBe("saved");
      expect(xaiStatus.keyHint).toBe(maskApiKey("xai_secret_value_9999"));
      expect(JSON.stringify(status)).not.toContain("xai_secret_value_9999");

      clearClassifierCredential("xai", credsPath);
      expect(classifier.status().resolvedProvider).toBeNull();
      expect(readFileSync(credsPath, "utf8")).not.toContain("xai_secret_value_9999");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("endpoint validation enforces https for remote hosts and rejects embedded credentials", () => {
    expect(resolveClassifierEndpoint("custom", "http://127.0.0.1:11434/v1/chat/completions")).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(resolveClassifierEndpoint("custom", "http://example.com/v1/chat/completions")).toBeNull();
    expect(resolveClassifierEndpoint("custom", "https://user:pass@example.com/v1/chat/completions")).toBeNull();
    expect(resolveClassifierEndpoint("jev", "https://api.typesafe.ai/v1/systemone")).toBe("https://api.typesafe.ai/v1/systemone");
  });

  test("test() reports clear diagnostics when unconfigured or when provider succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-classifier-test-"));
    try {
      const empty = new PermissionClassifier({
        policyPath: join(dir, "policy.json"),
        credentialsPath: join(dir, "creds.json"),
        env: {},
      });
      const failed = await empty.test();
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain("No classifier API key");

      const working = new PermissionClassifier({
        policyPath: join(dir, "policy.json"),
        credentialsPath: join(dir, "creds.json"),
        env: { TYPESAFE_API_KEY: "tsf_live_12345678" },
        fetchImpl: (async () => Response.json({
          model: "jev-latest",
          answers: {
            bucket: { type: "choice", choice: "reviewable", probabilities: { reviewable: 0.9 } },
            needs_operator_judgment: { type: "noul", noul: 0.1 },
          },
        })) as typeof fetch,
      });
      const ok = await working.test();
      expect(ok.ok).toBe(true);
      expect(ok.provider).toBe("jev");
      expect(ok.classification?.bucket).toBe("reviewable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("out-of-budget (HTTP 402) logs warning, cools down without blocking, and fails over in auto mode", async () => {
    const warnings: string[] = [];
    const calls: string[] = [];
    let clock = 10_000;
    const classifier = new PermissionClassifier({
      env: { TYPESAFE_API_KEY: "tsf_empty_budget_1234", OPENAI_API_KEY: "sk-backup-12345678" },
      now: () => clock,
      cooldownMs: 30_000,
      warn: (msg) => warnings.push(msg),
      fetchImpl: (async (url) => {
        const href = String(url);
        calls.push(href);
        if (href.includes("typesafe.ai")) {
          return new Response("insufficient credits", { status: 402 });
        }
        return Response.json({
          model: "gpt-4o-mini",
          choices: [{ message: { content: '{"bucket":"routine","confidence":0.95,"reason":"safe fallback"}' } }],
        });
      }) as typeof fetch,
    });

    // Call 1: hits Jev -> 402, logs warning, returns null without throwing, puts Jev in 30s cooldown.
    expect(await classifier.classify(sampleInput)).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("HTTP 402");
    expect(warnings[0]).not.toContain("tsf_empty_budget_1234");
    expect(classifier.status().lastError).toMatchObject({ provider: "jev", message: "TypeSafe Jev HTTP 402" });

    // Call 2 (in auto mode): skips cooled-down Jev immediately and fails over to OpenAI.
    const fallback = await classifier.classify(sampleInput);
    expect(fallback).toMatchObject({ provider: "openai", bucket: "routine" });

    // Direct Jev call while cooled down returns null in 0ms without making another HTTP call.
    const callsBefore = calls.length;
    expect(await classifier.classify(sampleInput, { provider: "jev" })).toBeNull();
    expect(calls.length).toBe(callsBefore);

    // After resetHealth (e.g. user topped up or replaced key), Jev is retried again.
    classifier.resetHealth("jev");
    expect(classifier.status().lastError).toBeUndefined();
    await classifier.classify(sampleInput, { provider: "jev" });
    expect(calls.length).toBe(callsBefore + 1);
  });
});

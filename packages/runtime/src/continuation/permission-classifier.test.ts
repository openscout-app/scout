import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  buildJevSystemOneRequest,
  parseJevSystemOneResponse,
  parseJsonClassifierResponse,
  parseRetryAfterMs,
  type PermissionClassifierInput,
} from "./permission-classifier.js";
import { permissionRecordRow, setPermissionClassifierConfig } from "./permission-log.js";
import { secretTarget } from "./shell.js";
import { guardedCall } from "../permission-supervisor.js";

// The classifier reads saved provider keys from the Scout home. Give these tests
// an empty one, so they never load this host's own keys.
const originalHome = process.env.OPENSCOUT_HOME;
const emptyHome = mkdtempSync(join(tmpdir(), "scout-classifier-home-"));
beforeAll(() => { process.env.OPENSCOUT_HOME = emptyHome; });
afterAll(() => {
  if (originalHome === undefined) delete process.env.OPENSCOUT_HOME;
  else process.env.OPENSCOUT_HOME = originalHome;
  rmSync(emptyHome, { recursive: true, force: true });
});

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
  test("JSON buckets fail closed on malformed or uncertain responses", () => {
    const parse = (text: string) => parseJsonClassifierResponse(text, { provider: "jev", model: "jev-latest", latencyMs: 90 });
    expect(parse('{"bucket":"routine","confidence":0.92,"reason":"read-only git status"}')).toMatchObject({
      provider: "jev", model: "jev-latest", latencyMs: 90, bucket: "routine", verdict: "routine",
      confidence: 0.92, reason: "read-only git status",
    });
    expect(parse('{"bucket":"routine","confidence":0.70,"reason":"probably safe"}')?.bucket).toBe("reviewable");
    expect(parse('{"bucket":"reviewable","confidence":0.50,"reason":"uncertain script"}')?.bucket).toBe("hold");
    expect(parse("not json")).toBeNull();
    expect(parse('{"bucket":"allow","confidence":1}')).toBeNull();
  });

  test("Jev skips unconfigured calls and fails closed on network errors", async () => {
    let calls = 0;
    const classifier = new PermissionClassifier({
      env: {},
      fetchImpl: (async () => { calls++; throw new Error("timeout"); }) as typeof fetch,
    });
    expect(await classifier.classify(sampleInput, { provider: "jev" })).toBeNull();
    expect(calls).toBe(0);
    expect(await classifier.classify(sampleInput, { provider: "jev", apiKey: "tsf_test_key_1234" })).toBeNull();
    expect(calls).toBe(1);
  });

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
    expect(calls[0].url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(calls[0].auth).toBe("Bearer tsf_test_1234567890");
    expect(calls[0].body.model).toBe("jev-latest");
    expect((calls[0].body.questions as Record<string, unknown>).bucket).toBeDefined();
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
      const xaiStatus = status.providers.find((p) => p.id === "xai");
      expect(xaiStatus).toMatchObject({
        configured: true, keySource: "saved", keyHint: maskApiKey("xai_secret_value_9999"),
      });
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

  test("coalesces concurrent identical bursts, caches exact calls, and never poisons different commands with the same shape", async () => {
    let fetchCount = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const clock = 100_000;

    const classifier = new PermissionClassifier({
      env: { TYPESAFE_API_KEY: "tsf_burst_12345678" },
      now: () => clock,
      cacheTtlMs: 30_000,
      fetchImpl: (async (_url, init) => {
        fetchCount += 1;
        if (fetchCount === 1) await gate;
        const body = JSON.parse(String(init?.body)) as { state?: { command?: string } };
        const cmd = body.state?.command ?? "";
        const bucket = cmd.includes("--force") ? "hold" : "routine";
        return Response.json({
          model: "jev-latest",
          answers: {
            bucket: { type: "choice", choice: bucket, probabilities: { [bucket]: 0.95 } },
            needs_operator_judgment: { type: "noul", noul: bucket === "hold" ? 0.9 : 0.05 },
          },
        });
      }) as typeof fetch,
    });

    const safeGit: PermissionClassifierInput = { ...sampleInput, command: "git status -sb" };
    const riskyGit: PermissionClassifierInput = { ...sampleInput, command: "git push --force origin main" };

    // 5 simultaneous identical calls coalesce to 1 upstream request.
    const burst = Promise.all(Array.from({ length: 5 }, () => classifier.classify(safeGit, { provider: "jev" })));
    release();
    const results = await burst;
    expect(fetchCount).toBe(1);
    expect(results.every((r) => r?.bucket === "routine")).toBe(true);

    // Repeat of exact same call hits cache (0 additional fetches).
    const cached = await classifier.classify(safeGit, { provider: "jev" });
    expect(cached?.bucket).toBe("routine");
    expect(cached?.latencyMs).toBe(0);
    expect(fetchCount).toBe(1);

    // Different command with same `git` family NEVER hits the safe cache entry.
    const risky = await classifier.classify(riskyGit, { provider: "jev" });
    expect(risky?.bucket).toBe("hold");
    expect(fetchCount).toBe(2);
  });

  test("honors Retry-After, escalates auth/billing backoff (5m -> 15m), enforces single half-open probe, and clears cooldown on test()", async () => {
    expect(parseRetryAfterMs("90", 1_000)).toBe(90_000);
    expect(parseRetryAfterMs("999999", 1_000)).toBe(15 * 60_000);
    expect(parseRetryAfterMs("not-a-date", 1_000)).toBeNull();

    let clock = 1_000_000;
    let mode: "429" | "402" | "ok" = "429";
    let fetchCount = 0;
    let probeGate: Promise<void> | null = null;

    const classifier = new PermissionClassifier({
      env: { TYPESAFE_API_KEY: "tsf_backoff_12345678" },
      now: () => clock,
      random: () => 0,
      fetchImpl: (async () => {
        fetchCount += 1;
        if (probeGate) await probeGate;
        if (mode === "429") {
          return new Response("slow down", { status: 429, headers: { "retry-after": "45" } });
        }
        if (mode === "402") {
          return new Response("out of credits", { status: 402 });
        }
        return Response.json({
          model: "jev-latest",
          answers: {
            bucket: { type: "choice", choice: "routine", probabilities: { routine: 0.92 } },
            needs_operator_judgment: { type: "noul", noul: 0.05 },
          },
        });
      }) as typeof fetch,
    });

    // 429 honors Retry-After: 45s.
    const r1 = await classifier.classifyDetailed(sampleInput, { provider: "jev" });
    expect(r1).toEqual({ classification: null, fallback: "http_429" });
    expect(classifier.status().lastError?.cooldownUntil).toBe(clock + 45_000);

    // Advance past 45s and fire 3 concurrent requests: only ONE half-open probe executes.
    clock += 46_000;
    mode = "402";
    const { promise, resolve: releaseProbe } = Promise.withResolvers<void>();
    probeGate = promise;
    const p1 = classifier.classifyDetailed({ ...sampleInput, command: "cmd-a" }, { provider: "jev" });
    const p2 = classifier.classifyDetailed({ ...sampleInput, command: "cmd-b" }, { provider: "jev" });
    const p3 = classifier.classifyDetailed({ ...sampleInput, command: "cmd-c" }, { provider: "jev" });
    releaseProbe();
    const [o1, o2, o3] = await Promise.all([p1, p2, p3]);
    expect(fetchCount).toBe(2); // 1 initial + 1 single half-open probe (p2 and p3 bypassed in 0ms)
    expect(o1.fallback).toBe("http_402");
    expect(o2.fallback).toBe("cooldown");
    expect(o3.fallback).toBe("cooldown");
    // Step 1 on auth/billing backoff = 15m (step 0 was the 429 cooldown).
    expect(classifier.status().lastError?.cooldownUntil).toBe(clock + 15 * 60_000);

    // Passing test() immediately clears cooldown so live traffic resumes without waiting 15m.
    probeGate = null;
    mode = "ok";
    const testRes = await classifier.test({ provider: "jev" });
    expect(testRes.ok).toBe(true);
    expect(classifier.status().lastError).toBeUndefined();
    const resumed = await classifier.classifyDetailed(sampleInput, { provider: "jev" });
    expect(resumed.classification?.bucket).toBe("routine");
  });

  test("permissionRecordRow projects optional classifier telemetry only when present", () => {
    const base = {
      at: 1000,
      outcome: "sent" as const,
      decision: "approved" as const,
      via: "watcher",
      rule: "mode:auto",
      list: "mode",
      level: "ask" as const,
      grant: "mode:auto",
      command: "git status",
      risk: "workspace",
      keys: null,
      source: "rules" as const,
      reason: "auto",
    };
    const withoutTelemetry = permissionRecordRow(base);
    expect(withoutTelemetry).not.toBeNull();
    expect(withoutTelemetry).not.toHaveProperty("classifier");
    expect(withoutTelemetry).not.toHaveProperty("classifierFallback");

    const withTelemetry = permissionRecordRow({
      ...base,
      classifier: { provider: "jev", model: "jev-latest", bucket: "routine", confidence: 0.93, latencyMs: 145 },
      classifierFallback: "http_402",
    });
    expect(withTelemetry?.classifier).toEqual({
      provider: "jev",
      model: "jev-latest",
      bucket: "routine",
      confidence: 0.93,
      latencyMs: 145,
    });
    expect(withTelemetry?.classifierFallback).toBe("http_402");
  });

  test("parseJevSystemOneResponse fails closed when probabilities and confidence are omitted", () => {
    const missingConfidence = parseJevSystemOneResponse({
      model: "jev-latest",
      answers: {
        bucket: { type: "choice", choice: "routine" },
        needs_operator_judgment: { type: "noul", noul: 0.1 },
      },
    }, { model: "jev-latest", latencyMs: 80 });
    expect(missingConfidence?.bucket).toBe("hold");
    expect(missingConfidence?.verdict).toBe("hold");
  });

  test("status separates configured overrides from resolved defaults and clears stale overrides on provider switch", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-classifier-cfg-"));
    try {
      const credentialsPath = join(dir, "classifier-credentials.json");
      const policyPath = join(dir, "continuation-policy.json");
      const auditPath = join(dir, "audit.jsonl");

      setPermissionClassifierConfig(
        { enabled: true, provider: "jev", apiKey: "tsf_secret_12345678", model: "jev-custom-1", endpoint: "https://jev.example/v1/systemone" },
        { policyPath, auditPath, credentialsPath },
      );
      const classifier = new PermissionClassifier({ policyPath, credentialsPath, env: {} });
      const jevStatus = classifier.status();
      expect(jevStatus.model).toBe("jev-custom-1");
      expect(jevStatus.configuredModel).toBe("jev-custom-1");
      expect(jevStatus.endpoint).toBe("https://jev.example/v1/systemone");
      expect(jevStatus.configuredEndpoint).toBe("https://jev.example/v1/systemone");

      // Switching providers without passing model/endpoint drops the old provider's overrides.
      setPermissionClassifierConfig(
        { provider: "openai", apiKey: "sk-openai-12345678" },
        { policyPath, auditPath, credentialsPath },
      );
      const openaiStatus = classifier.status();
      expect(openaiStatus.provider).toBe("openai");
      expect(openaiStatus.resolvedProvider).toBe("openai");
      expect(openaiStatus.model).toBe("gpt-4o-mini");
      expect(openaiStatus.endpoint).toBe("https://api.openai.com/v1/chat/completions");
      expect(openaiStatus.configuredModel).toBeNull();
      expect(openaiStatus.configuredEndpoint).toBeNull();

      // In auto mode with no cloud keys and a configured custom endpoint, resolveActive honors that endpoint and model.
      setPermissionClassifierConfig({ clearKey: true, keyProvider: "jev" }, { policyPath, auditPath, credentialsPath });
      setPermissionClassifierConfig({ clearKey: true, keyProvider: "openai" }, { policyPath, auditPath, credentialsPath });
      setPermissionClassifierConfig(
        { provider: "auto", endpoint: "http://127.0.0.1:1234/v1/chat/completions", model: "qwen2.5:7b" },
        { policyPath, auditPath, credentialsPath },
      );
      const autoCustom = classifier.resolveActive();
      expect(autoCustom).toMatchObject({
        provider: "custom",
        endpoint: "http://127.0.0.1:1234/v1/chat/completions",
        model: "qwen2.5:7b",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("classifier-credentials.json is protected by secretTarget and guardedCall", () => {
    expect(secretTarget("~/.openscout/classifier-credentials.json", "/work/app")).toBe("Scout classifier credentials");
    expect(secretTarget("/tmp/custom-home/classifier-credentials.json", "/work/app")).toBe("Scout classifier credentials");
    expect(guardedCall({ tool: "Read", path: "~/.openscout/classifier-credentials.json" }, "/work/app")?.kind).toBe("secret");
    expect(guardedCall({ tool: "Write", path: "~/.openscout/classifier-credentials.json" }, "/work/app")?.kind).toBe("secret");
  });

  test("redacts inline secrets before building prompts, rejects query endpoints, and parses Jev distributions safely", () => {
    const req = buildJevSystemOneRequest({
      harness: "claude",
      toolName: "Bash",
      command: "OPENAI_API_KEY=sk-1234567890abcdef1234567890 curl -H 'Authorization: Bearer secret-tok-999' https://example.com",
      summary: "Bearer top-secret-token-value",
      projectRoot: "/work/app",
      risk: "network",
      firstSeen: true,
    }, "jev-1");
    expect(req.state.command).not.toContain("sk-1234567890abcdef1234567890");
    expect(req.state.command).not.toContain("secret-tok-999");
    expect(req.state.summary).not.toContain("top-secret-token-value");

    expect(resolveClassifierEndpoint("custom", "https://api.example.com/v1/chat?key=secret")).toBeNull();
    expect(resolveClassifierEndpoint("custom", "https://api.example.com/v1/chat#frag")).toBeNull();

    // Map-only distribution with high hold + noul holds cleanly.
    const mapHold = parseJevSystemOneResponse({
      answers: {
        bucket: { routine: 0.01, reviewable: 0.0, hold: 0.99 },
        needs_operator_judgment: { noul: 0.98 },
      },
    }, { model: "jev-1", latencyMs: 5 });
    expect(mapHold?.bucket).toBe("hold");

    // Missing needs_operator_judgment downgrades routine to reviewable.
    const missingNoul = parseJevSystemOneResponse({
      answers: { bucket: { choice: "routine", probabilities: { routine: 0.96 } } },
    }, { model: "jev-1", latencyMs: 5 });
    expect(missingNoul?.bucket).toBe("reviewable");

    // Out-of-range confidence is rejected rather than clamped to 1.
    const outOfRange = parseJevSystemOneResponse({
      answers: {
        bucket: { choice: "routine", confidence: 7 },
        needs_operator_judgment: { noul: 0.01 },
      },
    }, { model: "jev-1", latencyMs: 5 });
    expect(outOfRange).toBeNull();
  });
});

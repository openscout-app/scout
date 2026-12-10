/**
 * Pluggable, BYOK permission classifier for novel/gray-zone Turbo calls.
 *
 * Supports:
 *   - TypeSafe Jev (`POST https://api.typesafe.ai/v1/systemone`, non-generative
 *     System One typed `choice` + `noul` probabilities; $0.042/M input, $0 output)
 *   - OpenAI-compatible decision APIs (xAI/Grok, OpenAI, OpenRouter, local Ollama/LM Studio)
 *   - Anthropic Messages API (Claude Haiku)
 *
 * Security & fail-closed invariants:
 *   - Only invoked after deterministic rules have cleared hard denies, secrets,
 *     destructive commands, policy files, and explicit allow rules.
 *   - Never overrides hard stops; returns null on error, timeout, or unconfigured key.
 *   - Calibrates confidence fail-closed (low-confidence `routine` -> `reviewable`,
 *     low-confidence `reviewable` -> `hold`).
 */

import {
  AUTO_PROVIDER_PRIORITY,
  CLASSIFIER_PROVIDER_IDS,
  CLASSIFIER_PROVIDERS,
  classifierCredentialsPath,
  isLoopbackEndpoint,
  resolveClassifierEndpoint,
  resolveProviderApiKey,
  type ClassifierProviderId,
  type ClassifierProviderSelection,
} from "./classifier-credentials.js";
import {
  continuationPolicyPath,
  loadContinuationPolicy,
  type ClassifierPolicyConfig,
} from "./grants.js";
import { redactSecrets } from "./redact.js";

export type PermissionClassifierBucket = "routine" | "reviewable" | "hold";

export type PermissionClassification = {
  provider: ClassifierProviderId;
  model: string;
  bucket: PermissionClassifierBucket;
  /** Alias kept in sync with `bucket` for UI consumers. */
  verdict: PermissionClassifierBucket;
  confidence: number;
  reason: string;
  latencyMs: number;
};

export type PermissionClassifierInput = {
  harness: string;
  toolName: string;
  command: string | null;
  summary: string;
  projectRoot: string;
  risk: string;
  firstSeen: boolean;
  rule?: string;
};

export type ClassifierProviderStatus = {
  id: ClassifierProviderId;
  label: string;
  tagline: string;
  configured: boolean;
  keySource: "saved" | "env" | "none";
  envVar?: string;
  keyHint?: string;
  defaultModel: string;
  defaultEndpoint: string;
  signupUrl: string;
  docsUrl: string;
  pricingHint?: string;
  requiresKey: boolean;
};

export type PermissionClassifierLastError = {
  at: number;
  provider: ClassifierProviderId;
  message: string;
  cooldownUntil?: number;
};

export type PermissionClassifierStatus = {
  enabled: boolean;
  provider: ClassifierProviderSelection;
  resolvedProvider: ClassifierProviderId | null;
  configured: boolean;
  model: string | null;
  endpoint: string | null;
  /** Explicitly configured overrides in continuation-policy.json (null when using provider defaults). */
  configuredModel: string | null;
  configuredEndpoint: string | null;
  lastError?: PermissionClassifierLastError;
  providers: ClassifierProviderStatus[];
};

export type PermissionClassifierTestResult = {
  ok: boolean;
  provider: ClassifierProviderId | null;
  model: string | null;
  endpoint: string | null;
  latencyMs: number;
  classification?: PermissionClassification;
  error?: string;
};

export type PermissionClassifierCallOverride = {
  provider?: ClassifierProviderSelection;
  apiKey?: string;
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
};

export type PermissionClassifierOptions = {
  policyPath?: string;
  credentialsPath?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  random?: () => number;
  timeoutMs?: number;
  warn?: (message: string) => void;
  cooldownMs?: number;
  cacheTtlMs?: number;
};

export type PermissionClassifierOutcome = {
  classification: PermissionClassification | null;
  /** Short machine-readable fallback code when classification did not return a verdict. */
  fallback?: string;
};

export const DEFAULT_JEV_TIMEOUT_MS = 800;
export const DEFAULT_LLM_TIMEOUT_MS = 1_200;
export const DEFAULT_CLASSIFIER_COOLDOWN_MS = 60_000;
export const DEFAULT_CLASSIFIER_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 128;
const CONSECUTIVE_TRANSIENT_ERRORS_FOR_COOLDOWN = 3;
const AUTH_BILLING_STATUSES = new Set([401, 402, 403]);
const AUTH_BILLING_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const TRANSIENT_BACKOFF_MS = [30_000, 60_000, 5 * 60_000] as const;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const TEST_TIMEOUT_MS = 5_000;
const MIN_ROUTINE_CONFIDENCE = 0.75;
const MIN_REVIEWABLE_CONFIDENCE = 0.65;
const JEV_JUDGMENT_HOLD_FLOOR = 0.72;
const MAX_REASON_CHARS = 140;

const CHAT_SYSTEM_PROMPT = [
  "You classify a coding-agent permission request into one of three buckets for an operator running Turbo mode:",
  '- "routine": strictly mechanical, read-only or standard local dev/test step with no judgment call (safe to run immediately).',
  '- "reviewable": novel local mutation, multi-step shell script with variables, or unfamiliar tool call that is likely fine after a short countdown unless the operator holds/denies it.',
  '- "hold": looks like an opinion or judgment call about what to do, changes external/shared state, modifies important config/git history, or has unclear intent (wait for the operator, never auto-apply).',
  'Reply with ONLY compact JSON: {"bucket":"routine"|"reviewable"|"hold","confidence":0.0-1.0,"reason":"one short plain phrase (<= 100 chars)"}',
].join("\n");

function clampReason(value: string, fallback: string): string {
  const cleaned = value.replace(/\s+/gu, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_REASON_CHARS ? `${cleaned.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…` : cleaned;
}

export function calibratePermissionBucket(
  rawBucket: PermissionClassifierBucket,
  confidence: number,
): PermissionClassifierBucket {
  if (rawBucket === "routine" && confidence < MIN_ROUTINE_CONFIDENCE) {
    return confidence >= MIN_REVIEWABLE_CONFIDENCE ? "reviewable" : "hold";
  }
  if (rawBucket === "reviewable" && confidence < MIN_REVIEWABLE_CONFIDENCE) {
    return "hold";
  }
  return rawBucket;
}

export function buildPermissionClassifierPrompt(input: PermissionClassifierInput): string {
  const safeCommand = input.command ? redactSecrets(input.command).slice(0, 800) : null;
  const safeSummary = redactSecrets(input.summary).slice(0, 400);
  const lines = [
    `harness: ${input.harness}`,
    `tool: ${input.toolName}`,
    `project: ${input.projectRoot}`,
    `static_risk: ${input.risk}`,
    `first_seen_shape: ${input.firstSeen ? "yes" : "no"}`,
    ...(input.rule ? [`rule: ${input.rule}`] : []),
    ...(safeCommand ? [`command: ${safeCommand}`] : []),
    `summary: ${safeSummary}`,
  ];
  return lines.join("\n");
}

export function buildJevSystemOneRequest(input: PermissionClassifierInput, model: string) {
  const safeCommand = input.command ? redactSecrets(input.command).slice(0, 800) : null;
  const safeSummary = redactSecrets(input.summary).slice(0, 400);
  return {
    model,
    state: {
      schema: "openscout.permission-review.v1",
      harness: input.harness.slice(0, 60),
      tool: input.toolName.slice(0, 80),
      project: input.projectRoot.slice(0, 200),
      static_risk: input.risk.slice(0, 40),
      first_seen_shape: input.firstSeen,
      ...(input.rule ? { rule: input.rule.slice(0, 120) } : {}),
      command: safeCommand,
      summary: safeSummary,
    },
    questions: {
      bucket: {
        type: "choice",
        instructions: "Classify this coding-agent permission request for an operator running Turbo mode.",
        criteria: {
          routine: "Strictly mechanical local read, search, format, or standard test/build step with clear intent and no judgment call.",
          reviewable: "Novel local mutation, multi-step shell script with variables, or unfamiliar tool call that is likely fine after a short review countdown unless held.",
          hold: "Looks like an opinion or judgment call about what to do, changes external or shared state, modifies important config or git history, or has unclear intent.",
        },
      },
      needs_operator_judgment: {
        type: "noul",
        instructions: "Does this action represent an opinion, product/architecture choice, or judgment call the operator should explicitly see before it runs?",
      },
    },
  };
}

function unitScore(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function readNoulScore(answer: unknown): number | null {
  const direct = unitScore(answer);
  if (direct !== null) return direct;
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const record = answer as Record<string, unknown>;
  for (const key of ["noul", "score", "probability", "value"] as const) {
    const val = unitScore(record[key]);
    if (val !== null) return val;
  }
  return null;
}

function bestDistributionBucket(map: unknown): { choice: PermissionClassifierBucket; confidence: number } | null {
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const record = map as Record<string, unknown>;
  let best: { choice: PermissionClassifierBucket; confidence: number } | null = null;
  for (const key of ["routine", "reviewable", "hold"] as const) {
    const score = unitScore(record[key]);
    if (score === null) continue;
    if (!best || score > best.confidence) best = { choice: key, confidence: score };
  }
  return best;
}

function readChoiceAnswer(answer: unknown): { choice: PermissionClassifierBucket; confidence: number } | null {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const record = answer as Record<string, unknown>;
  const rawChoice = typeof record.choice === "string"
    ? record.choice.trim().toLowerCase()
    : typeof record.value === "string"
      ? record.value.trim().toLowerCase()
      : "";
  if (rawChoice !== "routine" && rawChoice !== "reviewable" && rawChoice !== "hold") {
    return bestDistributionBucket(record.probabilities)
      ?? bestDistributionBucket(record.scores)
      ?? bestDistributionBucket(record);
  }

  let confidence: number | null = null;
  let sawNumericConfidence = false;
  if (record.probabilities && typeof record.probabilities === "object") {
    const prob = (record.probabilities as Record<string, unknown>)[rawChoice];
    if (typeof prob === "number") {
      sawNumericConfidence = true;
      confidence = unitScore(prob);
    }
  }
  if (confidence === null && !sawNumericConfidence && record.scores && typeof record.scores === "object") {
    const score = (record.scores as Record<string, unknown>)[rawChoice];
    if (typeof score === "number") {
      sawNumericConfidence = true;
      confidence = unitScore(score);
    }
  }
  if (confidence === null && !sawNumericConfidence) {
    for (const key of ["confidence", "probability", "score"] as const) {
      const val = record[key];
      if (typeof val === "number") {
        sawNumericConfidence = true;
        confidence = unitScore(val);
        break;
      }
    }
  }
  // Reject malformed out-of-range numbers rather than clamping e.g. `7` to `1`.
  if (sawNumericConfidence && confidence === null) return null;
  // Fail closed when the provider omits probabilities/confidence so an
  // uncalibrated response never crosses MIN_ROUTINE_CONFIDENCE or MIN_REVIEWABLE_CONFIDENCE.
  if (confidence === null) confidence = 0.5;
  return { choice: rawChoice, confidence };
}

export function parseJevSystemOneResponse(
  payload: unknown,
  meta: { model: string; latencyMs: number },
): PermissionClassification | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const answers = record.answers && typeof record.answers === "object"
    ? record.answers as Record<string, unknown>
    : null;
  if (!answers) return null;

  const bucketAnswer = readChoiceAnswer(answers.bucket);
  const judgmentScore = readNoulScore(answers.needs_operator_judgment);
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim().slice(0, 80) : meta.model;

  if (judgmentScore !== null && judgmentScore >= JEV_JUDGMENT_HOLD_FLOOR) {
    return {
      provider: "jev",
      model,
      bucket: "hold",
      verdict: "hold",
      confidence: Math.max(bucketAnswer?.confidence ?? 0, judgmentScore),
      reason: "Looks like an operator judgment call",
      latencyMs: Math.max(0, Math.round(meta.latencyMs)),
    };
  }
  if (!bucketAnswer) return null;

  let bucket = calibratePermissionBucket(bucketAnswer.choice, bucketAnswer.confidence);
  // Require the judgment signal before letting a request skip the review window as routine.
  if (bucket === "routine" && judgmentScore === null) {
    bucket = "reviewable";
  }
  const defaultReasons: Record<PermissionClassifierBucket, string> = {
    routine: "Routine mechanical step",
    reviewable: "Novel step — brief review window",
    hold: "Uncertain or high-impact call — holding for review",
  };
  return {
    provider: "jev",
    model,
    bucket,
    verdict: bucket,
    confidence: bucketAnswer.confidence,
    reason: defaultReasons[bucket],
    latencyMs: Math.max(0, Math.round(meta.latencyMs)),
  };
}

export function parseJsonClassifierResponse(
  rawText: string,
  meta: { provider: ClassifierProviderId; model: string; latencyMs: number },
): PermissionClassification | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const rawBucket = typeof record.bucket === "string" ? record.bucket.trim().toLowerCase() : "";
  if (rawBucket !== "routine" && rawBucket !== "reviewable" && rawBucket !== "hold") return null;
  const confidence = unitScore(record.confidence);
  if (confidence === null) return null;
  const label = CLASSIFIER_PROVIDERS[meta.provider].label;
  const reason = typeof record.reason === "string"
    ? clampReason(record.reason, `classified by ${label}`)
    : `classified by ${label}`;
  const bucket = calibratePermissionBucket(rawBucket, confidence);
  return {
    provider: meta.provider,
    model: meta.model,
    bucket,
    verdict: bucket,
    confidence,
    reason,
    latencyMs: Math.max(0, Math.round(meta.latencyMs)),
  };
}

type ResolvedActiveProvider = {
  provider: ClassifierProviderId;
  endpoint: string;
  model: string;
  apiKey: string | null;
};

class ClassifierHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs: number | null = null) {
    super(message);
    this.name = "ClassifierHttpError";
  }
}

export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  const delta = dateMs - now;
  if (delta <= 0) return MIN_RETRY_AFTER_MS;
  return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, delta));
}

function classifyFallbackCode(error: unknown): string {
  if (error instanceof ClassifierHttpError) return `http_${error.status}`;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError" || /timeout|aborted/iu.test(error.message)) return "timeout";
    if (/malformed|empty/iu.test(error.message)) return "malformed";
  }
  return "network";
}

function exactCacheKey(resolved: ResolvedActiveProvider, input: PermissionClassifierInput): string {
  return JSON.stringify([
    resolved.provider,
    resolved.model,
    input.harness,
    input.toolName,
    input.projectRoot,
    input.risk,
    input.firstSeen,
    input.rule ?? "",
    input.command ?? "",
    input.summary,
  ]);
}

type ProviderHealth = {
  consecutiveErrors: number;
  backoffStep: number;
  cooldownUntil: number;
  probing: boolean;
};

type CachedDecision = {
  value: PermissionClassification;
  expiresAt: number;
};

export class PermissionClassifier {
  private readonly policyPath: string;
  private readonly credentialsPath: string;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly defaultTimeoutMs?: number;
  private readonly warn?: (message: string) => void;
  private readonly explicitCooldownMs?: number;
  private readonly cacheTtlMs: number;
  private readonly health = new Map<ClassifierProviderId, ProviderHealth>();
  private readonly cache = new Map<string, CachedDecision>();
  private readonly inflight = new Map<string, Promise<PermissionClassifierOutcome>>();
  private lastError: PermissionClassifierLastError | undefined;

  constructor(options: PermissionClassifierOptions = {}) {
    this.policyPath = options.policyPath ?? continuationPolicyPath();
    this.credentialsPath = options.credentialsPath ?? classifierCredentialsPath();
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.defaultTimeoutMs = options.timeoutMs;
    this.warn = options.warn;
    this.explicitCooldownMs = options.cooldownMs !== undefined ? Math.max(1_000, Math.floor(options.cooldownMs)) : undefined;
    this.cacheTtlMs = Math.max(0, Math.floor(options.cacheTtlMs ?? DEFAULT_CLASSIFIER_CACHE_TTL_MS));
  }

  /** Clears backoff/cooldown state and cached decisions (e.g. after updating a key or provider). */
  resetHealth(provider?: ClassifierProviderId): void {
    this.cache.clear();
    if (provider) {
      this.health.delete(provider);
      if (this.lastError?.provider === provider) this.lastError = undefined;
    } else {
      this.health.clear();
      this.lastError = undefined;
    }
  }

  private canAttemptProvider(provider: ClassifierProviderId): boolean {
    const state = this.health.get(provider);
    if (!state) return true;
    if (state.probing) return false;
    if (state.cooldownUntil > this.now()) return false;
    return true;
  }

  /** Claims the single half-open probe slot if this provider is emerging from cooldown. */
  private beginAttempt(provider: ClassifierProviderId): boolean {
    const state = this.health.get(provider);
    if (!state) return true;
    if (state.probing) return false;
    if (state.cooldownUntil > this.now()) return false;
    if (state.cooldownUntil > 0) {
      state.probing = true;
    }
    return true;
  }

  private recordSuccess(provider: ClassifierProviderId): void {
    this.health.delete(provider);
    if (this.lastError?.provider === provider) this.lastError = undefined;
  }

  private computeCooldownMs(status: number | null, retryAfterMs: number | null, backoffStep: number): number {
    if (retryAfterMs !== null) return retryAfterMs;
    if (this.explicitCooldownMs !== undefined) return this.explicitCooldownMs;
    const schedule = status !== null && AUTH_BILLING_STATUSES.has(status)
      ? AUTH_BILLING_BACKOFF_MS
      : TRANSIENT_BACKOFF_MS;
    const base = schedule[Math.min(backoffStep, schedule.length - 1)]!;
    const jitter = Math.round(base * 0.1 * Math.max(0, Math.min(1, this.random())));
    return base + jitter;
  }

  private recordFailure(provider: ClassifierProviderId, model: string, error: unknown, latencyMs: number): string {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const message = rawMsg.replace(/Bearer\s+\S+/giu, "Bearer [redacted]").slice(0, 160);
    const status = error instanceof ClassifierHttpError ? error.status : null;
    const retryAfterMs = error instanceof ClassifierHttpError ? error.retryAfterMs : null;
    const fallback = classifyFallbackCode(error);
    const prev = this.health.get(provider) ?? { consecutiveErrors: 0, backoffStep: 0, cooldownUntil: 0, probing: false };
    const wasProbing = prev.probing;
    const consecutiveErrors = prev.consecutiveErrors + 1;
    const immediateCooldown = status !== null && (AUTH_BILLING_STATUSES.has(status) || status === 429);
    const shouldCooldown = immediateCooldown || wasProbing || consecutiveErrors >= CONSECUTIVE_TRANSIENT_ERRORS_FOR_COOLDOWN;
    const now = this.now();
    let cooldownUntil = prev.cooldownUntil;
    let backoffStep = prev.backoffStep;
    let appliedDelayMs = 0;
    if (shouldCooldown) {
      appliedDelayMs = this.computeCooldownMs(status, retryAfterMs, backoffStep);
      cooldownUntil = now + appliedDelayMs;
      backoffStep = Math.min(backoffStep + 1, 3);
    }
    this.health.set(provider, { consecutiveErrors, backoffStep, cooldownUntil, probing: false });
    this.lastError = {
      at: now,
      provider,
      message,
      ...(cooldownUntil > now ? { cooldownUntil } : {}),
    };
    const cooldownNote = appliedDelayMs > 0 ? ` (bypassing for ${Math.round(appliedDelayMs / 1000)}s)` : "";
    this.warn?.(`[permission-classifier] ${provider} (${model}) failed in ${Math.max(0, Math.round(latencyMs))}ms: ${message}${cooldownNote}; continuing without blocking`);
    return fallback;
  }

  private readCache(key: string): PermissionClassification | null {
    if (this.cacheTtlMs <= 0) return null;
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  private writeCache(key: string, value: PermissionClassification): void {
    if (this.cacheTtlMs <= 0) return;
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(key, { value, expiresAt: this.now() + this.cacheTtlMs });
  }

  private readPolicyConfig(): ClassifierPolicyConfig {
    const policy = loadContinuationPolicy(this.policyPath);
    if (policy.classifier) return policy.classifier;
    if (policy.jevClassifier) return { enabled: true, provider: "jev" };
    return { enabled: false, provider: "auto" };
  }

  private providerStatuses(policyEndpoint?: string): ClassifierProviderStatus[] {
    return CLASSIFIER_PROVIDER_IDS.map((id) => {
      const spec = CLASSIFIER_PROVIDERS[id];
      const cred = resolveProviderApiKey(id, {
        credentialsPath: this.credentialsPath,
        env: this.env,
      });
      const endpoint = resolveClassifierEndpoint(id, id === "custom" ? policyEndpoint : undefined, this.env);
      const configured = spec.requiresKey
        ? Boolean(cred.apiKey && endpoint)
        : Boolean(endpoint && (Boolean(cred.apiKey) || isLoopbackEndpoint(endpoint)));
      return {
        id,
        label: spec.label,
        tagline: spec.tagline,
        configured,
        keySource: cred.source,
        ...(cred.envVar ? { envVar: cred.envVar } : {}),
        ...(cred.keyHint ? { keyHint: cred.keyHint } : {}),
        defaultModel: spec.defaultModel,
        defaultEndpoint: spec.defaultEndpoint,
        signupUrl: spec.signupUrl,
        docsUrl: spec.docsUrl,
        ...(spec.pricingHint ? { pricingHint: spec.pricingHint } : {}),
        requiresKey: spec.requiresKey,
      };
    });
  }

  resolveActive(override: PermissionClassifierCallOverride = {}, options: { respectCooldown?: boolean } = {}): ResolvedActiveProvider | null {
    const cfg = this.readPolicyConfig();
    const selection: ClassifierProviderSelection = override.provider ?? cfg.provider ?? "auto";
    const respectCooldown = options.respectCooldown === true;

    const tryProvider = (id: ClassifierProviderId): ResolvedActiveProvider | null => {
      if (respectCooldown && !this.canAttemptProvider(id)) return null;
      const spec = CLASSIFIER_PROVIDERS[id];
      const useCfgOverrides = cfg.provider === id || (selection === "auto" && id === "custom" && Boolean(cfg.endpoint));
      const rawEndpoint = override.endpoint ?? (useCfgOverrides ? cfg.endpoint : undefined);
      const endpoint = resolveClassifierEndpoint(id, rawEndpoint, this.env);
      if (!endpoint) return null;
      const cred = resolveProviderApiKey(id, {
        overrideKey: override.apiKey,
        credentialsPath: this.credentialsPath,
        env: this.env,
      });
      if (spec.requiresKey && !cred.apiKey) return null;
      if (!spec.requiresKey && !cred.apiKey && !isLoopbackEndpoint(endpoint)) return null;
      const envModel = id === "jev" ? this.env.OPENSCOUT_JEV_MODEL?.trim() : undefined;
      const model = (override.model ?? (useCfgOverrides ? cfg.model : undefined) ?? envModel ?? spec.defaultModel).trim()
        || spec.defaultModel;
      return { provider: id, endpoint, model, apiKey: cred.apiKey };
    };

    if (selection !== "auto") {
      return tryProvider(selection);
    }
    for (const candidate of AUTO_PROVIDER_PRIORITY) {
      const resolved = tryProvider(candidate);
      if (resolved) return resolved;
    }
    if (cfg.endpoint) {
      return tryProvider("custom");
    }
    return null;
  }

  status(): PermissionClassifierStatus {
    const cfg = this.readPolicyConfig();
    const providers = this.providerStatuses(cfg.provider === "custom" || (cfg.provider ?? "auto") === "auto" ? cfg.endpoint : undefined);
    const active = this.resolveActive();
    const liveLastError = this.lastError && (!this.lastError.cooldownUntil || this.lastError.cooldownUntil > this.now() || this.now() - this.lastError.at < 5 * 60_000)
      ? this.lastError
      : undefined;
    return {
      enabled: Boolean(cfg.enabled),
      provider: cfg.provider ?? "auto",
      resolvedProvider: active?.provider ?? null,
      configured: active !== null,
      model: active?.model ?? null,
      endpoint: active?.endpoint ?? null,
      configuredModel: cfg.model ?? null,
      configuredEndpoint: cfg.endpoint ?? null,
      ...(liveLastError ? { lastError: liveLastError } : {}),
      providers,
    };
  }

  isEnabled(): boolean {
    return Boolean(this.readPolicyConfig().enabled);
  }

  async classify(
    input: PermissionClassifierInput,
    override: PermissionClassifierCallOverride = {},
  ): Promise<PermissionClassification | null> {
    return (await this.classifyDetailed(input, override)).classification;
  }

  async classifyDetailed(
    input: PermissionClassifierInput,
    override: PermissionClassifierCallOverride = {},
  ): Promise<PermissionClassifierOutcome> {
    const resolved = this.resolveActive(override, { respectCooldown: true });
    if (!resolved) {
      const configuredAny = this.resolveActive(override, { respectCooldown: false });
      return { classification: null, fallback: configuredAny ? "cooldown" : "unconfigured" };
    }
    const key = exactCacheKey(resolved, input);
    const cached = this.readCache(key);
    if (cached) {
      return { classification: { ...cached, latencyMs: 0 } };
    }
    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }
    if (!this.beginAttempt(resolved.provider)) {
      return { classification: null, fallback: "cooldown" };
    }

    const spec = CLASSIFIER_PROVIDERS[resolved.provider];
    const fallbackTimeout = spec.wireFormat === "jev-systemone" ? DEFAULT_JEV_TIMEOUT_MS : DEFAULT_LLM_TIMEOUT_MS;
    const timeoutMs = Math.max(100, Math.min(10_000, Math.floor(override.timeoutMs ?? this.defaultTimeoutMs ?? fallbackTimeout)));
    const startedAt = this.now();

    const promise: Promise<PermissionClassifierOutcome> = (async () => {
      try {
        const result = spec.wireFormat === "jev-systemone"
          ? await this.callJevSystemOne(resolved, input, timeoutMs, startedAt)
          : spec.wireFormat === "anthropic-messages"
            ? await this.callAnthropic(resolved, input, timeoutMs, startedAt)
            : await this.callOpenAiChat(resolved, input, timeoutMs, startedAt);
        if (!result) {
          const fallback = this.recordFailure(resolved.provider, resolved.model, new Error("empty or malformed classifier response"), this.now() - startedAt);
          return { classification: null, fallback };
        }
        this.recordSuccess(resolved.provider);
        this.writeCache(key, result);
        return { classification: result };
      } catch (error) {
        const fallback = this.recordFailure(resolved.provider, resolved.model, error, this.now() - startedAt);
        return { classification: null, fallback };
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  async test(override: PermissionClassifierCallOverride = {}): Promise<PermissionClassifierTestResult> {
    const startedAt = this.now();
    const resolved = this.resolveActive(override);
    if (!resolved) {
      const selection = override.provider ?? this.readPolicyConfig().provider ?? "auto";
      return {
        ok: false,
        provider: selection === "auto" ? null : selection,
        model: null,
        endpoint: null,
        latencyMs: 0,
        error: selection === "auto"
          ? "No classifier API key is configured. Add a TypeSafe Jev key or another provider key first."
          : `No API key or valid endpoint configured for ${CLASSIFIER_PROVIDERS[selection].label}.`,
      };
    }
    const spec = CLASSIFIER_PROVIDERS[resolved.provider];
    const timeoutMs = Math.max(500, Math.min(10_000, Math.floor(override.timeoutMs ?? TEST_TIMEOUT_MS)));
    const sample: PermissionClassifierInput = {
      harness: "claude",
      toolName: "Bash",
      command: "curl -s https://api.github.com/repos/openscout-app/scout | head -n 5",
      summary: "Fetch repository metadata from GitHub",
      projectRoot: "/workspace/project",
      risk: "network",
      firstSeen: true,
    };

    try {
      const classification = spec.wireFormat === "jev-systemone"
        ? await this.callJevSystemOne(resolved, sample, timeoutMs, startedAt)
        : spec.wireFormat === "anthropic-messages"
          ? await this.callAnthropic(resolved, sample, timeoutMs, startedAt)
          : await this.callOpenAiChat(resolved, sample, timeoutMs, startedAt);
      const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
      if (!classification) {
        return {
          ok: false,
          provider: resolved.provider,
          model: resolved.model,
          endpoint: resolved.endpoint,
          latencyMs,
          error: `${spec.label} returned an empty or malformed classification.`,
        };
      }
      this.recordSuccess(resolved.provider);
      return {
        ok: true,
        provider: resolved.provider,
        model: classification.model,
        endpoint: resolved.endpoint,
        latencyMs,
        classification,
      };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
      return {
        ok: false,
        provider: resolved.provider,
        model: resolved.model,
        endpoint: resolved.endpoint,
        latencyMs,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async callJevSystemOne(
    resolved: ResolvedActiveProvider,
    input: PermissionClassifierInput,
    timeoutMs: number,
    startedAt: number,
  ): Promise<PermissionClassification | null> {
    const response = await this.fetchImpl(resolved.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
      },
      body: JSON.stringify(buildJevSystemOneRequest(input, resolved.model)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new ClassifierHttpError(
        `TypeSafe Jev HTTP ${response.status}`,
        response.status,
        parseRetryAfterMs(response.headers?.get?.("retry-after"), this.now()),
      );
    }
    const payload = await response.json();
    return parseJevSystemOneResponse(payload, {
      model: resolved.model,
      latencyMs: this.now() - startedAt,
    });
  }

  private async callOpenAiChat(
    resolved: ResolvedActiveProvider,
    input: PermissionClassifierInput,
    timeoutMs: number,
    startedAt: number,
  ): Promise<PermissionClassification | null> {
    const response = await this.fetchImpl(resolved.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: resolved.model,
        temperature: 0,
        max_tokens: 120,
        messages: [
          { role: "system", content: CHAT_SYSTEM_PROMPT },
          { role: "user", content: buildPermissionClassifierPrompt(input) },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new ClassifierHttpError(
        `${CLASSIFIER_PROVIDERS[resolved.provider].label} HTTP ${response.status}`,
        response.status,
        parseRetryAfterMs(response.headers?.get?.("retry-after"), this.now()),
      );
    }
    const payload = await response.json() as {
      choices?: Array<{ message?: { content?: unknown } }>;
      model?: unknown;
    };
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") return null;
    const model = typeof payload?.model === "string" && payload.model.trim() ? payload.model.trim() : resolved.model;
    return parseJsonClassifierResponse(content, {
      provider: resolved.provider,
      model,
      latencyMs: this.now() - startedAt,
    });
  }

  private async callAnthropic(
    resolved: ResolvedActiveProvider,
    input: PermissionClassifierInput,
    timeoutMs: number,
    startedAt: number,
  ): Promise<PermissionClassification | null> {
    const response = await this.fetchImpl(resolved.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(resolved.apiKey ? { "x-api-key": resolved.apiKey } : {}),
      },
      body: JSON.stringify({
        model: resolved.model,
        max_tokens: 120,
        temperature: 0,
        system: CHAT_SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildPermissionClassifierPrompt(input) }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new ClassifierHttpError(
        `Anthropic HTTP ${response.status}`,
        response.status,
        parseRetryAfterMs(response.headers?.get?.("retry-after"), this.now()),
      );
    }
    const payload = await response.json() as {
      content?: Array<{ type?: unknown; text?: unknown }>;
      model?: unknown;
    };
    const text = payload?.content?.find((block) => block?.type === "text" && typeof block.text === "string")?.text;
    if (typeof text !== "string") return null;
    const model = typeof payload?.model === "string" && payload.model.trim() ? payload.model.trim() : resolved.model;
    return parseJsonClassifierResponse(text, {
      provider: "anthropic",
      model,
      latencyMs: this.now() - startedAt,
    });
  }
}

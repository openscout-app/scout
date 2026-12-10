/**
 * Local BYOK credential storage and provider catalog for permission classifiers.
 *
 * Keys live strictly on this machine in `~/.openscout/classifier-credentials.json`
 * (mode 0600) or host environment variables — never in `continuation-policy.json`,
 * never committed to repositories, and never returned verbatim over HTTP.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveOpenScoutHome } from "../support-paths.js";

export const CLASSIFIER_PROVIDER_IDS = [
  "jev",
  "xai",
  "openai",
  "anthropic",
  "openrouter",
  "custom",
] as const;

export type ClassifierProviderId = (typeof CLASSIFIER_PROVIDER_IDS)[number];
export type ClassifierProviderSelection = "auto" | ClassifierProviderId;

export type ClassifierProviderSpec = {
  id: ClassifierProviderId;
  label: string;
  tagline: string;
  defaultEndpoint: string;
  defaultModel: string;
  envVars: readonly string[];
  signupUrl: string;
  docsUrl: string;
  pricingHint?: string;
  requiresKey: boolean;
  wireFormat: "jev-systemone" | "openai-chat" | "anthropic-messages";
};

export const CLASSIFIER_PROVIDERS: Readonly<Record<ClassifierProviderId, ClassifierProviderSpec>> = {
  jev: {
    id: "jev",
    label: "TypeSafe Jev",
    tagline: "Non-generative System One classifier (typed probabilities, ~200ms)",
    defaultEndpoint: "https://api.typesafe.ai/v1/systemone",
    defaultModel: "jev-latest",
    envVars: ["TYPESAFE_API_KEY"],
    signupUrl: "https://console.typesafe.ai",
    docsUrl: "https://docs.typesafe.ai",
    pricingHint: "$0.042/M input · free output",
    requiresKey: true,
    wireFormat: "jev-systemone",
  },
  xai: {
    id: "xai",
    label: "xAI (Grok)",
    tagline: "Fast Grok JSON classifier via xAI API",
    defaultEndpoint: "https://api.x.ai/v1/chat/completions",
    defaultModel: "grok-3-mini-fast",
    envVars: ["XAI_API_KEY", "SCOUT_XAI_API_KEY"],
    signupUrl: "https://console.x.ai",
    docsUrl: "https://docs.x.ai",
    requiresKey: true,
    wireFormat: "openai-chat",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    tagline: "GPT-4o mini structured JSON classifier",
    defaultEndpoint: "https://api.openai.com/v1/chat/completions",
    defaultModel: "gpt-4o-mini",
    envVars: ["OPENAI_API_KEY"],
    signupUrl: "https://platform.openai.com/api-keys",
    docsUrl: "https://platform.openai.com/docs",
    requiresKey: true,
    wireFormat: "openai-chat",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    tagline: "Claude Haiku structured JSON classifier",
    defaultEndpoint: "https://api.anthropic.com/v1/messages",
    defaultModel: "claude-haiku-4-5",
    envVars: ["ANTHROPIC_API_KEY"],
    signupUrl: "https://console.anthropic.com/settings/keys",
    docsUrl: "https://docs.anthropic.com",
    requiresKey: true,
    wireFormat: "anthropic-messages",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    tagline: "Bring your own OpenRouter key and model",
    defaultEndpoint: "https://openrouter.ai/api/v1/chat/completions",
    defaultModel: "openai/gpt-4o-mini",
    envVars: ["OPENROUTER_API_KEY", "SCOUT_OPENROUTER_API_KEY"],
    signupUrl: "https://openrouter.ai/keys",
    docsUrl: "https://openrouter.ai/docs",
    requiresKey: true,
    wireFormat: "openai-chat",
  },
  custom: {
    id: "custom",
    label: "Local / Custom",
    tagline: "Local Ollama, LM Studio, or any OpenAI-compatible endpoint",
    defaultEndpoint: "http://127.0.0.1:11434/v1/chat/completions",
    defaultModel: "llama3.2:3b",
    envVars: ["OPENSCOUT_CLASSIFIER_API_KEY"],
    signupUrl: "https://ollama.com",
    docsUrl: "https://docs.openscout.app",
    pricingHint: "Local · free",
    requiresKey: false,
    wireFormat: "openai-chat",
  },
};

export const AUTO_PROVIDER_PRIORITY: readonly ClassifierProviderId[] = [
  "jev",
  "xai",
  "openai",
  "anthropic",
  "openrouter",
];

export function isClassifierProviderId(value: unknown): value is ClassifierProviderId {
  return typeof value === "string" && (CLASSIFIER_PROVIDER_IDS as readonly string[]).includes(value);
}

export function isClassifierProviderSelection(value: unknown): value is ClassifierProviderSelection {
  return value === "auto" || isClassifierProviderId(value);
}

export function classifierCredentialsPath(): string {
  return join(resolveOpenScoutHome(), "classifier-credentials.json");
}

/**
 * Validates an endpoint URL. Requires https:, except loopback http: (127.0.0.1,
 * localhost, [::1]) for local Ollama/LM Studio or local test doubles. Rejects
 * embedded credentials.
 */
export function resolveClassifierEndpoint(
  provider: ClassifierProviderId,
  rawEndpoint?: string | null,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const spec = CLASSIFIER_PROVIDERS[provider];
  const envOverride = provider === "jev"
    ? (env.OPENSCOUT_JEV_ENDPOINT?.trim() || (env.TYPESAFE_BASE_URL?.trim() ? `${env.TYPESAFE_BASE_URL.trim().replace(/\/+$/u, "")}/systemone` : ""))
    : provider === "custom"
      ? (env.OPENSCOUT_CLASSIFIER_ENDPOINT?.trim() || "")
      : "";
  const candidate = rawEndpoint?.trim() || envOverride || spec.defaultEndpoint;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.toString();
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function maskApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 10) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

type StoredCredentialsFile = {
  version: 1;
  keys: Partial<Record<ClassifierProviderId, string>>;
};

export function readClassifierCredentials(path = classifierCredentialsPath()): Partial<Record<ClassifierProviderId, string>> {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const rawKeys = record.keys && typeof record.keys === "object" && !Array.isArray(record.keys)
      ? record.keys as Record<string, unknown>
      : {};
    const out: Partial<Record<ClassifierProviderId, string>> = {};
    for (const id of CLASSIFIER_PROVIDER_IDS) {
      const val = rawKeys[id];
      if (typeof val === "string" && val.trim()) out[id] = val.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function writeClassifierCredentialsFile(
  keys: Partial<Record<ClassifierProviderId, string>>,
  path = classifierCredentialsPath(),
): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload: StoredCredentialsFile = { version: 1, keys };
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* ignore on non-posix */ }
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* ignore on non-posix */ }
}

export function saveClassifierCredential(
  provider: ClassifierProviderId,
  apiKey: string,
  path = classifierCredentialsPath(),
): void {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    clearClassifierCredential(provider, path);
    return;
  }
  const current = readClassifierCredentials(path);
  current[provider] = trimmed;
  writeClassifierCredentialsFile(current, path);
}

export function clearClassifierCredential(
  provider: ClassifierProviderId,
  path = classifierCredentialsPath(),
): void {
  const current = readClassifierCredentials(path);
  if (!(provider in current)) return;
  delete current[provider];
  writeClassifierCredentialsFile(current, path);
}

export type ResolvedCredential = {
  apiKey: string | null;
  source: "saved" | "env" | "none";
  envVar?: string;
  keyHint?: string;
};

export function resolveProviderApiKey(
  provider: ClassifierProviderId,
  options: {
    overrideKey?: string | null;
    credentialsPath?: string;
    env?: Record<string, string | undefined>;
  } = {},
): ResolvedCredential {
  const override = options.overrideKey?.trim();
  if (override) {
    return { apiKey: override, source: "saved", keyHint: maskApiKey(override) };
  }
  const saved = readClassifierCredentials(options.credentialsPath)[provider]?.trim();
  if (saved) {
    return { apiKey: saved, source: "saved", keyHint: maskApiKey(saved) };
  }
  const env = options.env ?? process.env;
  for (const name of CLASSIFIER_PROVIDERS[provider].envVars) {
    const val = env[name]?.trim();
    if (val) {
      return { apiKey: val, source: "env", envVar: name, keyHint: maskApiKey(val) };
    }
  }
  return { apiKey: null, source: "none" };
}

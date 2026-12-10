/**
 * Compatibility facade for Jev permission classification, delegating to the
 * pluggable `PermissionClassifier` class (TypeSafe System One `/v1/systemone`).
 */

import {
  PermissionClassifier,
  parseJsonClassifierResponse,
  type PermissionClassification,
  type PermissionClassifierBucket,
  type PermissionClassifierInput,
} from "./permission-classifier.js";
import { CLASSIFIER_PROVIDERS, resolveProviderApiKey } from "./classifier-credentials.js";

export type JevPermissionBucket = PermissionClassifierBucket;
export type JevPermissionClassification = PermissionClassification;
export type JevPermissionInput = PermissionClassifierInput;

export type JevPermissionClassifierOptions = {
  apiKey?: string;
  baseUrl?: string;
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export const DEFAULT_JEV_BASE_URL = "https://api.typesafe.ai/v1";
export const DEFAULT_JEV_ENDPOINT = CLASSIFIER_PROVIDERS.jev.defaultEndpoint;
export const DEFAULT_JEV_MODEL = CLASSIFIER_PROVIDERS.jev.defaultModel;
export const DEFAULT_JEV_TIMEOUT_MS = 800;

export function parseJevPermissionResponse(
  rawText: string,
  meta: { model: string; latencyMs: number },
): PermissionClassification | null {
  return parseJsonClassifierResponse(rawText, {
    provider: "jev",
    model: meta.model,
    latencyMs: meta.latencyMs,
  });
}

export async function classifyPermissionWithJev(
  input: PermissionClassifierInput,
  options: JevPermissionClassifierOptions = {},
): Promise<PermissionClassification | null> {
  const endpoint = options.endpoint
    ?? (options.baseUrl ? `${options.baseUrl.replace(/\/+$/u, "")}/systemone` : undefined);
  const classifier = new PermissionClassifier({
    fetchImpl: options.fetchImpl,
    now: options.now,
    timeoutMs: options.timeoutMs,
  });
  return classifier.classify(input, {
    provider: "jev",
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export function isJevClassifierConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(resolveProviderApiKey("jev", { env }).apiKey);
}

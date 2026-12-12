import { randomUUID } from "node:crypto";
import {
  A2A_JSON_RPC_METHODS,
  CANONICAL_A2A_AUDIENCE,
  WORKLOAD_GRANT_TYPE,
  a2aTextFromMessage,
  a2aTextMessage,
  isA2ATerminalTaskState,
  type A2AJsonRpcRequest,
  type A2ATask,
  type A2ATaskState,
} from "@openscout/protocol";
import {
  issueWorkloadAuthorizationGrant,
  loadOrCreateWorkloadSigningKeySet,
  resolveOrCreateAgentWorkloadId,
  type WorkloadSigningKeyStoreOptions,
} from "@openscout/runtime";

import { DEFAULT_INLINE_ASK_TIMEOUT_SECONDS, MAX_INLINE_ASK_TIMEOUT_SECONDS } from "../broker/ask-types.ts";

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_OUTBOUND_SCOPES = ["a2a:request", "a2a:read-own"] as const;

export interface OutboundA2AAskOptions {
  targetUrl: string;
  body: string;
  senderId?: string;
  requestId?: string;
  contextId?: string;
  replyMode?: "notify" | "inline" | "none";
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  httpTimeoutMs?: number;
  /** Explicit bearer token (`osa2a_...` or provider bearer). Never echoed in outputs or errors. */
  bearerToken?: string;
  /** Optional WAG issuer URL for automatic `/oauth/token` exchange when no explicit bearer token is provided. */
  issuerUrl?: string;
  /** Optional WAG subject override (defaults to local agent workload ID or senderId). */
  subject?: string;
  env?: NodeJS.ProcessEnv;
  workloadOptions?: WorkloadSigningKeyStoreOptions;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onTask?: (result: OutboundA2AAskResult) => void;
  onEffectiveToken?: (token: string) => void;
}

export interface OutboundA2AAskResult {
  ok: boolean;
  targetUrl: string;
  taskId: string | null;
  contextId: string | null;
  state: A2ATaskState | "TASK_STATE_UNKNOWN";
  outputText: string | null;
  timedOut: boolean;
  task?: A2ATask;
  error?: string;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/**
 * Return true when a target string is a remote A2A HTTPS URL (or loopback HTTP URL for local testing).
 */
export function isRemoteA2AUrl(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function parseRemoteA2AUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Invalid remote A2A URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Remote A2A URLs must not contain embedded credentials.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
    throw new Error(`Remote A2A URL must use https:// (got '${parsed.protocol}').`);
  }
  if (parsed.search || /(?:osa2a_|ai_)[A-Za-z0-9_-]{16,}/.test(decodeURIComponent(parsed.pathname))) {
    throw new Error("Use a credential-free remote A2A URL without query parameters.");
  }
  if (parsed.hash) {
    parsed.hash = "";
  }
  return parsed;
}

function extractTaskOutputText(task: A2ATask | undefined): string | null {
  if (!task) return null;
  const artifactText = task.artifacts
    ?.flatMap((artifact) => artifact.parts ?? [])
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  if (artifactText) return artifactText;
  if (task.status?.message) {
    const statusText = a2aTextFromMessage(task.status.message);
    if (statusText) return statusText;
  }
  return null;
}

function originMatchesConfigured(targetUrl: URL, configuredOrigin: string | undefined): boolean {
  if (!configuredOrigin?.trim()) return false;
  try {
    return new URL(configuredOrigin.trim()).origin === targetUrl.origin;
  } catch {
    return false;
  }
}

function isOpenScoutHttpsOrigin(targetUrl: URL): boolean {
  return targetUrl.protocol === "https:"
    && (targetUrl.hostname === "openscout.app" || targetUrl.hostname.endsWith(".openscout.app"));
}

function accessHeaders(targetUrl: URL, env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  const cfId = env?.OPENSCOUT_A2A_CF_ACCESS_CLIENT_ID?.trim() || env?.CF_ACCESS_CLIENT_ID?.trim();
  const cfSecret = env?.OPENSCOUT_A2A_CF_ACCESS_CLIENT_SECRET?.trim() || env?.CF_ACCESS_CLIENT_SECRET?.trim();
  if (!cfId || !cfSecret) return headers;

  const allowedOrigin = env?.OPENSCOUT_A2A_CF_ACCESS_ORIGIN?.trim() || env?.OPENSCOUT_CF_ACCESS_ORIGIN?.trim();
  const bound = allowedOrigin
    ? originMatchesConfigured(targetUrl, allowedOrigin)
    : isOpenScoutHttpsOrigin(targetUrl);
  if (bound) {
    headers["cf-access-client-id"] = cfId;
    headers["cf-access-client-secret"] = cfSecret;
  }
  return headers;
}

function resolveOriginBoundAmbientToken(targetUrl: URL, env: NodeJS.ProcessEnv | undefined): string | undefined {
  const ambient = env?.OPENSCOUT_A2A_TOKEN?.trim();
  if (!ambient) return undefined;
  const configuredOrigin = env?.OPENSCOUT_A2A_TOKEN_ORIGIN?.trim();
  const allowed = configuredOrigin
    ? originMatchesConfigured(targetUrl, configuredOrigin)
    : targetUrl.origin === CANONICAL_A2A_AUDIENCE;
  return allowed ? ambient : undefined;
}

export async function exchangeA2AWagBearerToken(input: {
  targetUrl: URL;
  issuerUrl: string;
  subject: string;
  scopes?: readonly string[];
  env?: NodeJS.ProcessEnv;
  workloadOptions?: WorkloadSigningKeyStoreOptions;
  httpTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const httpTimeoutMs = input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const keySet = loadOrCreateWorkloadSigningKeySet(input.workloadOptions);
  const audience = input.targetUrl.origin === CANONICAL_A2A_AUDIENCE
    ? CANONICAL_A2A_AUDIENCE
    : input.targetUrl.origin;
  const scopes = input.scopes ?? DEFAULT_OUTBOUND_SCOPES;

  const { assertion } = issueWorkloadAuthorizationGrant({
    keySet,
    issuer: input.issuerUrl,
    subject: input.subject,
    audience,
    scope: scopes.join(" "),
    ttlSeconds: 120,
    allowLoopbackHttp: input.targetUrl.protocol === "http:",
  });

  const tokenEndpoint = `${input.targetUrl.origin}/oauth/token`;
  const form = new URLSearchParams({
    grant_type: WORKLOAD_GRANT_TYPE,
    assertion,
    resource: input.targetUrl.toString(),
    scope: scopes.join(" "),
  });

  const response = await fetchImpl(tokenEndpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(httpTimeoutMs),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      ...accessHeaders(input.targetUrl, input.env),
    },
    body: form.toString(),
  });

  const text = await response.text();
  let parsed: { access_token?: unknown; error?: unknown; error_description?: unknown } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    // Non-JSON error body handled below.
  }

  if (!response.ok || typeof parsed.access_token !== "string" || !parsed.access_token.trim()) {
    const detail = typeof parsed.error_description === "string"
      ? parsed.error_description
      : typeof parsed.error === "string"
      ? parsed.error
      : `HTTP ${response.status}`;
    throw new Error(`A2A token exchange failed at ${tokenEndpoint}: ${detail}`);
  }

  return parsed.access_token.trim();
}

async function postA2AJsonRpc<TResult>(input: {
  targetUrl: URL;
  rpc: A2AJsonRpcRequest;
  bearerToken?: string;
  env?: NodeJS.ProcessEnv;
  httpTimeoutMs: number;
  fetchImpl: typeof fetch;
}): Promise<TResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...accessHeaders(input.targetUrl, input.env),
  };
  if (input.bearerToken?.trim()) {
    headers.authorization = `Bearer ${input.bearerToken.trim()}`;
  }

  const response = await input.fetchImpl(input.targetUrl.toString(), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(input.httpTimeoutMs),
    headers,
    body: JSON.stringify(input.rpc),
  });

  const rawText = await response.text();
  let payload: { result?: TResult; error?: { code?: number; message?: string } } | null = null;
  try {
    payload = JSON.parse(rawText) as { result?: TResult; error?: { code?: number; message?: string } };
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail = payload?.error?.message
      ?? (payload && typeof (payload as { error?: unknown }).error === "string"
        ? String((payload as { error?: unknown }).error)
        : `HTTP ${response.status}`);
    throw new Error(`Remote A2A request failed (${response.status}): ${detail}`);
  }

  if (!payload || payload.error) {
    const code = payload?.error?.code !== undefined ? ` (code ${payload.error.code})` : "";
    const msg = payload?.error?.message ?? "Invalid JSON-RPC response from remote A2A target.";
    throw new Error(`Remote A2A error${code}: ${msg}`);
  }

  return payload.result as TResult;
}

/**
 * Send an outbound A2A 1.0 `SendMessage` request to a remote HTTPS target URL
 * (`https://a2a.openscout.app/@owner/agent`, `/t/<team>/<agent>`, `/w/<wl_...>`,
 * or any compliant A2A 1.0 endpoint).
 *
 * Acquires a resource-pinned bearer token from `--a2a-token` / `OPENSCOUT_A2A_TOKEN`,
 * or exchanges a short-lived local WAG assertion at `<origin>/oauth/token` when
 * `issuerUrl` / `OPENSCOUT_A2A_ISSUER` is configured.
 */
export async function runOutboundA2AAsk(
  options: OutboundA2AAskOptions,
): Promise<OutboundA2AAskResult> {
  const targetUrl = parseRemoteA2AUrl(options.targetUrl);
  const body = options.body.trim();
  if (!body) {
    throw new Error("A2A ask body must not be empty.");
  }

  const replyMode = options.replyMode ?? "notify";
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_INLINE_ASK_TIMEOUT_SECONDS;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_INLINE_ASK_TIMEOUT_SECONDS) {
    throw new Error(`Inline timeout must be between 1 and ${MAX_INLINE_ASK_TIMEOUT_SECONDS} seconds.`);
  }
  const client = await remoteClient(targetUrl, options);
  const requestId = options.requestId?.trim() || `a2a-${randomUUID()}`;
  const messageId = `msg-${randomUUID()}`;
  const message = a2aTextMessage({
    role: "ROLE_USER",
    text: body,
    messageId,
    ...(options.contextId?.trim() ? { contextId: options.contextId.trim() } : {}),
  });

  const sendResult = await postA2AJsonRpc<{ task?: A2ATask; message?: A2ATask["status"]["message"] }>({
    ...client,
    rpc: {
      jsonrpc: "2.0",
      id: requestId,
      method: A2A_JSON_RPC_METHODS.sendMessage,
      params: {
        message,
        configuration: {
          // Get the handle first, even for inline waits; a blocking send can
          // time out after dispatch without ever returning a resumable ID.
          blocking: false,
        },
      },
    },
  });

  let task: A2ATask | undefined = sendResult?.task;
  // Some A2A 1.0 servers return a Task directly as the result object.
  if (!task && sendResult && typeof sendResult === "object" && "id" in sendResult && "status" in sendResult) {
    task = sendResult as unknown as A2ATask;
  }

  // Some endpoints answer synchronously with a Message instead of a Task.
  if (!task && sendResult?.message) {
    return {
      ok: true,
      targetUrl: targetUrl.toString(),
      taskId: null,
      contextId: sendResult.message.contextId ?? null,
      state: "TASK_STATE_COMPLETED",
      outputText: a2aTextFromMessage(sendResult.message) || null,
      timedOut: false,
    };
  }

  if (!task?.id) throw new Error("Remote A2A returned no task ID or message. Do not blindly resubmit.");
  const initial = taskResult(client, task);
  if (replyMode !== "inline" || !canPoll(initial.state)) return initial;
  options.onTask?.(initial);
  return pollTask(client, task.id, options, timeoutSeconds, initial);
}

type ClientOptions = Omit<OutboundA2AAskOptions, "body" | "targetUrl">;

async function remoteClient(targetUrl: URL, options: ClientOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const httpTimeoutMs = Math.max(1_000, options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  let bearerToken = options.bearerToken?.trim()
    || (!options.issuerUrl ? resolveOriginBoundAmbientToken(targetUrl, options.env) : undefined)
    || undefined;

  if (!bearerToken) {
    const issuerUrl = options.issuerUrl?.trim() || options.env?.OPENSCOUT_A2A_ISSUER?.trim();
    if (issuerUrl) {
      const subject = options.subject?.trim()
        || options.env?.OPENSCOUT_A2A_SUBJECT?.trim()
        || resolveOrCreateAgentWorkloadId(options.senderId?.trim() || "operator", options.workloadOptions).workloadId;
      bearerToken = await exchangeA2AWagBearerToken({
        targetUrl,
        issuerUrl,
        subject,
        env: options.env,
        workloadOptions: options.workloadOptions,
        httpTimeoutMs,
        fetchImpl,
      });
    }
  }

  if (bearerToken) {
    options.onEffectiveToken?.(bearerToken);
  }
  return { targetUrl, bearerToken, env: options.env, fetchImpl, httpTimeoutMs };
}

type Client = Awaited<ReturnType<typeof remoteClient>>;

function taskResult(client: Client, task: A2ATask): OutboundA2AAskResult {
  const state = task.status?.state ?? "TASK_STATE_UNKNOWN";
  if (typeof task.id !== "string" || (task.contextId != null && typeof task.contextId !== "string") ||
      typeof state !== "string" || !/^TASK_STATE_[A-Z_]+$/.test(state)) {
    throw new Error("Invalid remote A2A task identifiers or state. Do not resubmit.");
  }
  const failed = state === "TASK_STATE_FAILED" || state === "TASK_STATE_REJECTED" || state === "TASK_STATE_CANCELED";
  const outputText = extractTaskOutputText(task);
  return {
    ok: !failed, targetUrl: client.targetUrl.toString(), taskId: task.id,
    contextId: task.contextId ?? null, state, outputText, timedOut: false, task,
    ...(failed ? { error: outputText ?? `Remote task ended in ${state}` } : {}),
  };
}

function canPoll(state: A2ATaskState) {
  return !isA2ATerminalTaskState(state) && state !== "TASK_STATE_INPUT_REQUIRED" && state !== "TASK_STATE_AUTH_REQUIRED";
}

export async function resumeRemoteTask(target: string, taskId: string, options: ClientOptions) {
  const client = await remoteClient(parseRemoteA2AUrl(target), options);
  const hint = `Set OPENSCOUT_A2A_TOKEN and OPENSCOUT_A2A_TOKEN_ORIGIN=${client.targetUrl.origin}, or OPENSCOUT_A2A_ISSUER for the original sender.`;
  if (!client.bearerToken) throw new Error(`Missing remote A2A credentials. ${hint}`);
  try {
    return await pollTask(client, taskId, options, options.timeoutSeconds);
  } catch (error) {
    if (error instanceof Error && /request failed \(40[13]\)/.test(error.message)) {
      throw new Error(`Remote A2A credentials rejected. ${hint}`);
    }
    throw error;
  }
}

async function pollTask(client: Client, taskId: string, options: ClientOptions,
  timeoutSeconds?: number, latest?: OutboundA2AAskResult): Promise<OutboundA2AAskResult> {
  const sleep = options.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const interval = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const deadline = timeoutSeconds === undefined ? Infinity : now() + timeoutSeconds * 1000;
  let polled = false;
  while (true) {
    if (latest) {
      const remaining = deadline - now();
      if (remaining <= 0) return { ...latest, timedOut: true };
      const delayMs = polled
        ? Math.min(interval, remaining)
        : Math.min(interval, Math.max(1, Math.floor(remaining / 2)));
      await sleep(delayMs);
      if (now() >= deadline) return { ...latest, timedOut: true };
    }
    try {
      const response = await postA2AJsonRpc<A2ATask | { task: A2ATask }>({
        ...client,
        httpTimeoutMs: Math.max(1, Math.min(client.httpTimeoutMs, deadline - now())),
        rpc: { jsonrpc: "2.0", id: randomUUID(), method: A2A_JSON_RPC_METHODS.getTask, params: { id: taskId } },
      });
      const task = response && "task" in response ? response.task : response;
      if (task?.id !== taskId || !task.status) throw new Error("Invalid or mismatched A2A GetTask receipt.");
      latest = taskResult(client, task);
      polled = true;
      if (!timeoutSeconds || !canPoll(latest.state)) return latest;
    } catch (error) {
      if (latest && now() >= deadline) return { ...latest, timedOut: true };
      if (latest) return { ...latest, ok: false, error: "GetTask failed. Check credentials and resume this task; do not resubmit." };
      throw error;
    }
  }
}

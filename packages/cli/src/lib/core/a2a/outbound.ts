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

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_INLINE_TIMEOUT_SECONDS = 30;
const MAX_INLINE_TIMEOUT_SECONDS = 300;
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
  if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return false;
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
    throw new Error(`Invalid remote A2A URL: '${raw}'.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Remote A2A URLs must not contain embedded credentials.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
    throw new Error(`Remote A2A URL must use https:// (got '${parsed.protocol}').`);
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

  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const httpTimeoutMs = Math.max(1_000, options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const replyMode = options.replyMode ?? "notify";
  const timeoutSeconds = Math.max(
    1,
    Math.min(MAX_INLINE_TIMEOUT_SECONDS, options.timeoutSeconds ?? DEFAULT_INLINE_TIMEOUT_SECONDS),
  );

  let bearerToken = options.bearerToken?.trim()
    || resolveOriginBoundAmbientToken(targetUrl, options.env)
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

  const requestId = options.requestId?.trim() || `a2a-${randomUUID()}`;
  const messageId = `msg-${randomUUID()}`;
  const message = a2aTextMessage({
    role: "ROLE_USER",
    text: body,
    messageId,
    ...(options.contextId?.trim() ? { contextId: options.contextId.trim() } : {}),
  });

  const sendResult = await postA2AJsonRpc<{ task?: A2ATask; message?: A2ATask["status"]["message"] }>({
    targetUrl,
    rpc: {
      jsonrpc: "2.0",
      id: requestId,
      method: A2A_JSON_RPC_METHODS.sendMessage,
      params: {
        message,
        configuration: {
          blocking: replyMode === "inline",
        },
      },
    },
    bearerToken,
    env: options.env,
    httpTimeoutMs,
    fetchImpl,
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

  const taskId = task?.id ?? null;
  let state: A2ATaskState = task?.status?.state ?? "TASK_STATE_UNKNOWN";

  if (replyMode !== "inline" || !taskId || isA2ATerminalTaskState(state) || state === "TASK_STATE_INPUT_REQUIRED") {
    const failed = state === "TASK_STATE_FAILED" || state === "TASK_STATE_REJECTED" || state === "TASK_STATE_CANCELED";
    return {
      ok: !failed,
      targetUrl: targetUrl.toString(),
      taskId,
      contextId: task?.contextId ?? null,
      state,
      outputText: extractTaskOutputText(task),
      timedOut: false,
      ...(task ? { task } : {}),
      ...(failed ? { error: extractTaskOutputText(task) ?? `Remote task ended in ${state}` } : {}),
    };
  }

  const deadline = now() + timeoutSeconds * 1000;
  let pollSeq = 0;
  while (now() < deadline) {
    await sleep(pollIntervalMs);
    pollSeq += 1;
    const polled = await postA2AJsonRpc<A2ATask>({
      targetUrl,
      rpc: {
        jsonrpc: "2.0",
        id: `${requestId}:poll:${pollSeq}`,
        method: A2A_JSON_RPC_METHODS.getTask,
        params: { id: taskId },
      },
      bearerToken,
      env: options.env,
      httpTimeoutMs,
      fetchImpl,
    });
    if (polled && typeof polled === "object" && "status" in polled) {
      task = polled;
      state = polled.status?.state ?? state;
      if (isA2ATerminalTaskState(state) || state === "TASK_STATE_INPUT_REQUIRED") {
        const failed = state === "TASK_STATE_FAILED" || state === "TASK_STATE_REJECTED" || state === "TASK_STATE_CANCELED";
        return {
          ok: !failed,
          targetUrl: targetUrl.toString(),
          taskId,
          contextId: task.contextId ?? null,
          state,
          outputText: extractTaskOutputText(task),
          timedOut: false,
          task,
          ...(failed ? { error: extractTaskOutputText(task) ?? `Remote task ended in ${state}` } : {}),
        };
      }
    }
  }

  return {
    ok: true,
    targetUrl: targetUrl.toString(),
    taskId,
    contextId: task?.contextId ?? null,
    state,
    outputText: extractTaskOutputText(task),
    timedOut: true,
    ...(task ? { task } : {}),
  };
}

import { randomUUID } from "node:crypto";

import type {
  AgentEndpoint,
  InvocationRequest,
  MetadataMap,
  A2AJsonRpcMethod,
  A2AJsonRpcResponse,
  A2APart,
} from "@openscout/protocol";
import {
  A2A_JSON_RPC_METHODS,
  A2A_LEGACY_JSON_RPC_METHODS,
  projectA2APart,
} from "@openscout/protocol";

const DEFAULT_A2A_INVOCATION_TIMEOUT_MS = 120_000;
const MAX_ERROR_BODY_CHARS = 2_000;

export type A2AHttpInvocationResult = {
  output: string;
  externalSessionId?: string | null;
  metadata?: Record<string, unknown>;
};

type A2AJsonRpcError = NonNullable<A2AJsonRpcResponse["error"]>;

type A2AWireStyle = "strict" | "canonical" | "legacy";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function metadataRecord(metadata: MetadataMap | undefined, key: string): Record<string, unknown> | null {
  return asRecord(metadata?.[key]);
}

function recordStringValue(record: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function interfaceLooksA2A(entry: Record<string, unknown>): boolean {
  const protocol = recordStringValue(entry, "protocol")?.toLowerCase();
  const binding = recordStringValue(entry, "protocolBinding")?.toLowerCase();
  if (binding) return binding === "jsonrpc" || binding === "a2a-jsonrpc";
  return (protocol === "a2a" || protocol === "a2a-jsonrpc")
    && recordStringValue(entry, "transport")?.toLowerCase() !== "grpc";
}

function normalizedHttpUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function executionInterfaces(source: MetadataMap | null | undefined) {
  const interfaces = source?.supportedInterfaces;
  const routes: Array<{ url: string; version: string | null; tenant?: string }> = [];
  let versionHint: string | null = null;
  if (Array.isArray(interfaces)) {
    for (const candidate of interfaces) {
      const entry = asRecord(candidate);
      if (!entry || !interfaceLooksA2A(entry)) continue;
      const url = normalizedHttpUrl(recordStringValue(entry, "url"));
      const version = recordStringValue(entry, "protocolVersion");
      if (url) {
        // Tenant is opaque: do not trim, decode or infer it from a local identity.
        const tenant = typeof entry.tenant === "string" && entry.tenant.length ? entry.tenant : undefined;
        routes.push({ url, version, tenant });
      } else if (!entry.url) {
        // Older endpoint records may store a version separately, never a routable tenant.
        versionHint ??= version;
      }
    }
  }
  return { routes, version: routes.length ? routes[0].version : versionHint };
}

/** Resolve explicit URL overrides against the full binding, not just its origin. */
function endpointPeer(endpoint: AgentEndpoint) {
  const metadata = endpoint.metadata;
  const card = metadataRecord(metadata, "a2aAgentCard") ?? metadataRecord(metadata, "agentCard");
  const advertised = executionInterfaces(card);
  const configured = executionInterfaces(metadata);
  const url = normalizedHttpUrl(recordStringValue(metadata, "a2aExecutionUrl") ?? recordStringValue(metadata, "a2aUrl"))
    ?? normalizedHttpUrl(recordStringValue(card, "url"))
    ?? advertised.routes[0]?.url
    ?? configured.routes[0]?.url
    ?? normalizedHttpUrl(endpoint.address);
  const selected = advertised.routes.find(route => route.url === url)
    ?? configured.routes.find(route => route.url === url);
  const version = recordStringValue(metadata, "a2aProtocolVersion")
    ?? recordStringValue(card, "protocolVersion")
    ?? selected?.version
    ?? advertised.version
    ?? configured.version;
  return { url, version, tenant: selected?.tenant };
}

// Liveness also needs to recognize an offline HTTP route before it considers a process probe.
export function a2aExecutionUrlForEndpoint(endpoint: AgentEndpoint): string | null {
  return endpointPeer(endpoint).url;
}

export function isA2AHttpEndpoint(endpoint: AgentEndpoint | null | undefined): boolean {
  return Boolean(
    endpoint
      && endpoint.transport === "http"
      && endpoint.state !== "offline"
      && a2aExecutionUrlForEndpoint(endpoint),
  );
}

function endpointHeaders(endpoint: AgentEndpoint): Record<string, string> {
  const configured = metadataRecord(endpoint.metadata, "a2aHeaders") ?? metadataRecord(endpoint.metadata, "headers");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  for (const [key, value] of Object.entries(configured ?? {})) {
    if (typeof value === "string" && key.trim()) {
      headers[key] = value;
    }
  }
  return headers;
}

function endpointA2AWireStyle(endpoint: AgentEndpoint, version: string | null): A2AWireStyle {
  const configured = recordStringValue(endpoint.metadata, "a2aWireStyle")
    ?? recordStringValue(endpoint.metadata, "a2aJsonRpcStyle");
  if (configured === "strict") return "strict";
  if (configured === "canonical" || configured === "v1") {
    return "canonical";
  }
  if (configured === "legacy" || configured === "slash") {
    return "legacy";
  }
  return version?.startsWith("1.") ? "canonical" : "legacy";
}

function endpointMessageSendMethodAttempts(endpoint: AgentEndpoint, version: string | null): Array<{
  method: A2AJsonRpcMethod;
  style: A2AWireStyle;
}> {
  const configured = recordStringValue(endpoint.metadata, "a2aJsonRpcMethod")
    ?? recordStringValue(endpoint.metadata, "a2aMessageSendMethod");
  const style = endpointA2AWireStyle(endpoint, version);
  if (style === "strict") {
    if (configured && configured !== A2A_JSON_RPC_METHODS.sendMessage) {
      throw new Error("Strict A2A requires SendMessage.");
    }
    return [{ method: A2A_JSON_RPC_METHODS.sendMessage, style }];
  }
  if (configured) {
    return [{
      method: configured as A2AJsonRpcMethod,
      style: configured === A2A_JSON_RPC_METHODS.sendMessage ? "canonical" : configured.includes("/") ? "legacy" : style,
    }];
  }

  return style === "canonical"
    ? [
        { method: A2A_JSON_RPC_METHODS.sendMessage, style: "canonical" },
        { method: A2A_LEGACY_JSON_RPC_METHODS.sendMessage, style: "legacy" },
      ]
    : [
        { method: A2A_LEGACY_JSON_RPC_METHODS.sendMessage, style: "legacy" },
        { method: A2A_JSON_RPC_METHODS.sendMessage, style: "canonical" },
      ];
}

function definedRecord(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
}

function a2aContextIdForInvocation(
  endpoint: AgentEndpoint,
  invocation: InvocationRequest,
): string | undefined {
  const explicit = invocation.execution?.targetSessionId?.trim();
  if (explicit) {
    return explicit;
  }
  if (invocation.execution?.session === "existing") {
    return endpoint.sessionId?.trim() || recordStringValue(endpoint.metadata, "externalSessionId") || undefined;
  }
  return undefined;
}

function buildA2AMessage(
  endpoint: AgentEndpoint,
  invocation: InvocationRequest,
  style: A2AWireStyle,
  messageId: string,
  parts: readonly A2APart[],
): Record<string, unknown> {
  const contextId = a2aContextIdForInvocation(endpoint, invocation);
  const wireFormat = style === "legacy" ? "legacy" : "strict";
  return definedRecord({
    ...(style === "legacy" ? { kind: "message" } : {}),
    role: style === "legacy" ? "user" : "ROLE_USER",
    messageId,
    contextId,
    parts: parts.map(part => projectA2APart(part, { wireFormat })),
    // Invocation metadata and context belong to the local broker, not the peer.
    metadata: style === "legacy"
      ? definedRecord({
          scoutInvocationId: invocation.id,
          scoutRequesterId: invocation.requesterId,
          scoutAction: invocation.action,
          scoutLabels: invocation.labels,
        })
      : { scoutInvocationId: invocation.id },
  });
}

/** Never copy peer-supplied metadata, links or inline bytes into the flight. */
function resultFromPeer(endpointUrl: string, result: unknown): A2AHttpInvocationResult {
  const envelope = asRecord(result);
  const record = asRecord(envelope?.task) ?? asRecord(envelope?.message) ?? envelope;
  const status = asRecord(record?.status);
  const evidence: Record<string, number> = {};
  function readParts(container: unknown): string {
    const parts = asRecord(container)?.parts;
    if (!Array.isArray(parts)) return "";
    const text: string[] = [];
    for (const part of parts) {
      try {
        const projected = projectA2APart(part, { wireFormat: "strict" });
        if ("text" in projected) {
          if ((!part.type || part.type === "text") && projected.text.trim()) text.push(projected.text.trim());
        } else {
          const kind = "url" in projected ? "url" : "raw" in projected ? "raw" : "data";
          evidence[kind] = (evidence[kind] ?? 0) + 1;
        }
      } catch {
        // An unrecognized or unsafe attachment must not erase the peer's text answer.
      }
    }
    return text.join("\n\n");
  }

  let output = Array.isArray(record?.artifacts)
    ? record.artifacts.map(readParts).filter(Boolean).join("\n\n")
    : readParts(record);
  if (!output) output = readParts(status?.message);
  if (!output && Array.isArray(record?.history)) {
    for (const message of [...record.history].reverse()) {
      if (message?.role !== "agent" && message?.role !== "ROLE_AGENT") continue;
      output = readParts(message);
      if (output) break;
    }
  }
  const taskId = recordStringValue(record, "id") ?? recordStringValue(record, "taskId");
  const contextId = recordStringValue(record, "contextId");
  return {
    output,
    externalSessionId: contextId ?? taskId,
    metadata: definedRecord({
      a2aExecutionUrl: endpointUrl,
      a2aTaskId: taskId ?? undefined,
      a2aContextId: contextId ?? undefined,
      a2aState: recordStringValue(status, "state") ?? undefined,
      a2aEvidence: Object.keys(evidence).length ? evidence : undefined,
    }),
  };
}

/**
 * The peer answered with a JSON-RPC error. The turn failed, but the answer
 * proves the endpoint is reachable, so routing must keep it.
 */
export class A2APeerError extends Error {
  readonly code: number | string | undefined;

  constructor(message: string, code?: number | string) {
    super(message);
    this.name = "A2APeerError";
    this.code = code;
  }
}

function jsonRpcErrorMessage(error: A2AJsonRpcError): string {
  const message = typeof error.message === "string" && error.message.trim()
    ? error.message.trim()
    : "A2A endpoint returned a JSON-RPC error";
  const code = error.code === undefined ? "" : ` (${String(error.code)})`;
  // A peer can echo the submitted parts and credentials in error.data.
  return `${message.slice(0, MAX_ERROR_BODY_CHARS)}${code}`;
}

async function parseJsonResponse(response: Response, endpointUrl: string): Promise<A2AJsonRpcResponse> {
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      `A2A endpoint ${endpointUrl} returned non-JSON response (${response.status} ${response.statusText}).`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `A2A endpoint ${endpointUrl} rejected request (${response.status} ${response.statusText}).`,
    );
  }

  const record = asRecord(parsed);
  if (!record) {
    throw new Error(
      `A2A endpoint ${endpointUrl} returned an invalid JSON-RPC response.`,
    );
  }
  return record as unknown as A2AJsonRpcResponse;
}

function invocationTimeoutMs(invocation: InvocationRequest): number {
  if (typeof invocation.timeoutMs === "number" && Number.isFinite(invocation.timeoutMs) && invocation.timeoutMs > 0) {
    return Math.floor(invocation.timeoutMs);
  }
  return DEFAULT_A2A_INVOCATION_TIMEOUT_MS;
}

async function sendA2AJsonRpcRequest(
  endpoint: AgentEndpoint,
  endpointUrl: string,
  method: A2AJsonRpcMethod,
  params: Record<string, unknown>,
  invocation: InvocationRequest,
): Promise<A2AJsonRpcResponse> {
  const request = {
    jsonrpc: "2.0",
    id: randomUUID(),
    method,
    params,
  };

  let response: Response;
  try {
    response = await fetch(endpointUrl, {
      method: "POST",
      // Consent covers this interface only; a 307/308 must not replay evidence elsewhere.
      redirect: "error",
      headers: endpointHeaders(endpoint),
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(invocationTimeoutMs(invocation)),
    });
  } catch (error) {
    throw new Error(
      `A2A endpoint ${endpointUrl} could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return parseJsonResponse(response, endpointUrl);
}

function shouldTryLegacyFallback(error: A2AJsonRpcError): boolean {
  return error.code === -32601 || error.code === -32602;
}

export async function invokeA2AHttpEndpoint(
  endpoint: AgentEndpoint,
  invocation: InvocationRequest,
  /** Only parts explicitly authorized for this peer; never forward arbitrary invocation attachments. */
  options: { parts?: readonly A2APart[] } = {},
): Promise<A2AHttpInvocationResult> {
  const { url: endpointUrl, version, tenant } = endpointPeer(endpoint);
  if (endpoint.state === "offline" || endpoint.transport !== "http") {
    throw new Error(`Endpoint ${endpoint.id} is not an available A2A HTTP endpoint.`);
  }
  if (!endpointUrl) {
    throw new Error(`Endpoint ${endpoint.id} is missing an A2A execution URL.`);
  }
  if (options.parts?.length && !invocation.task.trim()) throw new Error("A2A evidence needs a readable request.");

  const attempts = endpointMessageSendMethodAttempts(endpoint, version);
  const messageId = invocation.messageId ?? randomUUID();
  const parts = [{ text: invocation.task }, ...(options.parts ?? [])];
  let payload: A2AJsonRpcResponse | null = null;
  for (const [index, attempt] of attempts.entries()) {
    const message = buildA2AMessage(endpoint, invocation, attempt.style, messageId, parts);
    const scoped = attempt.method === A2A_JSON_RPC_METHODS.sendMessage && tenant !== undefined;
    const params = scoped ? { message, tenant } : { message };
    payload = await sendA2AJsonRpcRequest(endpoint, endpointUrl, attempt.method, params, invocation);
    // A legacy retry cannot represent the tenant and could reach a different agent.
    if (scoped || !payload.error || index === attempts.length - 1 || !shouldTryLegacyFallback(payload.error)) {
      break;
    }
  }
  if (!payload) {
    throw new Error(`A2A endpoint ${endpointUrl} did not return a JSON-RPC response.`);
  }
  if (payload.error) {
    const code = typeof payload.error.code === "number" || typeof payload.error.code === "string" ? payload.error.code : undefined;
    throw new A2APeerError(jsonRpcErrorMessage(payload.error), code);
  }

  return resultFromPeer(endpointUrl, payload.result);
}

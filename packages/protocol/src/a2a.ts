import {
  buildScopedA2ASecuritySchemes,
  isEdgeRoutableScope,
  type AgentExposurePolicy,
} from "./a2a-exposure.js";
import type { MetadataMap, ScoutId } from "./common.js";
import type { FlightRecord, InvocationRequest } from "./invocations.js";
import type { ScoutAgentCard } from "./scout-agent-card.js";

export const A2A_PROTOCOL_VERSION = "1.0";
export const A2A_JSON_RPC_CONTENT_TYPE = "application/json";
export const A2A_HTTP_JSON_CONTENT_TYPE = "application/a2a+json";

/** No negotiation means the existing hybrid Scout representation, not a silent upgrade. */
export type A2AWireFormat = "strict" | "legacy" | "compat";
export interface A2AWireOptions {
  wireFormat?: A2AWireFormat;
  protocolVersion?: string;
  strict?: boolean;
}

export function resolveA2AWireFormat(options: A2AWireOptions = {}): A2AWireFormat {
  const { protocolVersion, wireFormat, strict } = options;
  if (strict && wireFormat && wireFormat !== "strict") {
    throw new Error("Conflicting A2A wire formats.");
  }
  if (strict || wireFormat === "strict") {
    if (protocolVersion !== undefined && !protocolVersion.startsWith("1.")) {
      throw new Error("Strict A2A requires protocol version 1.x.");
    }
    return "strict";
  }
  if (wireFormat) return wireFormat;
  if (protocolVersion?.startsWith("0.")) return "legacy";
  if (protocolVersion?.startsWith("1.")) return "strict";
  return "compat";
}

export const A2A_JSON_RPC_METHODS = {
  sendMessage: "SendMessage",
  sendStreamingMessage: "SendStreamingMessage",
  getTask: "GetTask",
  listTasks: "ListTasks",
  cancelTask: "CancelTask",
  subscribeToTask: "SubscribeToTask",
  createTaskPushNotificationConfig: "CreateTaskPushNotificationConfig",
  getTaskPushNotificationConfig: "GetTaskPushNotificationConfig",
  listTaskPushNotificationConfigs: "ListTaskPushNotificationConfigs",
  deleteTaskPushNotificationConfig: "DeleteTaskPushNotificationConfig",
  getExtendedAgentCard: "GetExtendedAgentCard",
} as const;

export const A2A_LEGACY_JSON_RPC_METHODS = {
  sendMessage: "message/send",
  sendStreamingMessage: "message/stream",
  getTask: "tasks/get",
  listTasks: "tasks/list",
  cancelTask: "tasks/cancel",
  subscribeToTask: "tasks/subscribe",
  getExtendedAgentCard: "agent/getAuthenticatedExtendedCard",
} as const;

export type A2AJsonRpcMethod =
  typeof A2A_JSON_RPC_METHODS[keyof typeof A2A_JSON_RPC_METHODS]
  | typeof A2A_LEGACY_JSON_RPC_METHODS[keyof typeof A2A_LEGACY_JSON_RPC_METHODS];

export type A2ARole = "ROLE_USER" | "ROLE_AGENT";

export type A2ATaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_AUTH_REQUIRED"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_UNKNOWN";

export type A2APart = {
  metadata?: MetadataMap;
  mediaType?: string;
  filename?: string;
} & (
  | { kind?: "text"; text: string }
  | { kind?: "data"; data: unknown }
  | { url: string }
  | { raw: string }
  | {
      kind?: "file";
      file: {
        name?: string;
        mimeType?: string;
        bytes?: string;
        uri?: string;
      };
    }
);

export interface A2AMessage {
  role: A2ARole;
  parts: A2APart[];
  messageId: ScoutId;
  taskId?: ScoutId;
  contextId?: ScoutId;
  extensions?: string[];
  metadata?: MetadataMap;
}

export interface A2AArtifact {
  artifactId: ScoutId;
  name?: string;
  description?: string;
  parts: A2APart[];
  metadata?: MetadataMap;
}

export interface A2ATaskStatus {
  state: A2ATaskState;
  message?: A2AMessage;
  timestamp?: string;
}

export interface A2ATask {
  id: ScoutId;
  contextId: ScoutId;
  status: A2ATaskStatus;
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: MetadataMap;
}

export interface A2ATaskStatusUpdateEvent {
  taskId: ScoutId;
  contextId: ScoutId;
  status: A2ATaskStatus;
  final?: boolean;
  metadata?: MetadataMap;
}

export interface A2ATaskArtifactUpdateEvent {
  taskId: ScoutId;
  contextId: ScoutId;
  artifact: A2AArtifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: MetadataMap;
}

export type A2AStreamResponse =
  | { task: A2ATask }
  | { message: A2AMessage }
  | { statusUpdate: A2ATaskStatusUpdateEvent }
  | { artifactUpdate: A2ATaskArtifactUpdateEvent };

export interface A2AAgentProvider {
  organization: string;
  url?: string;
}

export interface A2AAgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  stateTransitionHistory?: boolean;
  extendedAgentCard?: boolean;
  extensions?: Array<{
    uri: string;
    description?: string;
    required?: boolean;
    params?: MetadataMap;
  }>;
}

export interface A2AAgentSkill {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2AAgentInterface {
  url: string;
  transport?: string;
  protocolBinding: string;
  protocolVersion?: string;
  tenant?: string;
}

export interface A2AAgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  preferredTransport?: string;
  provider?: A2AAgentProvider;
  version?: string;
  documentationUrl?: string;
  capabilities: A2AAgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2AAgentSkill[];
  supportedInterfaces?: A2AAgentInterface[];
  securitySchemes?: Record<string, unknown>;
  security?: Array<Record<string, string[]>>;
  iconUrl?: string;
  signatures?: unknown[];
  metadata?: MetadataMap;
}

type A2AStrictSecurityScheme =
  | { httpAuthSecurityScheme: { scheme: string; bearerFormat?: string; description?: string } }
  | { apiKeySecurityScheme: { name: string; location: string; description?: string } };

/** 1.0 advertises the binding, URL and protocol version together on the interface. */
export interface A2AStrictAgentCard extends Omit<A2AAgentCard,
  "protocolVersion" | "url" | "preferredTransport" | "security" | "metadata" | "supportedInterfaces" | "capabilities"
> {
  version: string;
  capabilities: Omit<A2AAgentCapabilities, "stateTransitionHistory">;
  supportedInterfaces: Array<Omit<A2AAgentInterface, "transport"> & { protocolVersion: string }>;
  securitySchemes?: Record<string, A2AStrictSecurityScheme>;
  securityRequirements?: Array<{ schemes: Record<string, { list: string[] }> }>;
}

export interface A2AJsonRpcRequest<TParams = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  method: A2AJsonRpcMethod | string;
  params?: TParams;
}

export interface A2AJsonRpcResponse<TResult = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: TResult;
  error?: A2AJsonRpcError;
}

export interface A2AJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface A2ASendMessageParams {
  /** Opaque routing value from the selected AgentInterface, not a grant. */
  tenant?: string;
  message: A2AMessage;
  configuration?: {
    acceptedOutputModes?: string[];
    historyLength?: number;
    blocking?: boolean;
    pushNotificationConfig?: unknown;
  };
  metadata?: MetadataMap;
}

export interface A2ATaskIdParams {
  id?: string;
  taskId?: string;
  metadata?: MetadataMap;
}

export interface A2AListTasksParams {
  contextId?: string;
  limit?: number;
  pageSize?: number;
  pageToken?: string;
  state?: A2ATaskState | string;
  metadata?: MetadataMap;
}

export interface A2AListTasksResult {
  tasks: A2ATask[];
  pageSize: number;
  nextPageToken?: string;
  totalSize?: number;
}

export function a2aTaskStateFromFlightState(state: FlightRecord["state"]): A2ATaskState {
  switch (state) {
    case "queued":
    case "waking":
      return "TASK_STATE_SUBMITTED";
    case "running":
      return "TASK_STATE_WORKING";
    case "waiting":
      return "TASK_STATE_INPUT_REQUIRED";
    case "completed":
      return "TASK_STATE_COMPLETED";
    case "failed":
      return "TASK_STATE_FAILED";
    case "cancelled":
      return "TASK_STATE_CANCELED";
    default: {
      const exhaustive: never = state;
      void exhaustive;
      return "TASK_STATE_UNKNOWN";
    }
  }
}

export function isA2ATerminalTaskState(state: A2ATaskState): boolean {
  return state === "TASK_STATE_COMPLETED"
    || state === "TASK_STATE_FAILED"
    || state === "TASK_STATE_CANCELED"
    || state === "TASK_STATE_REJECTED";
}

export function a2aTextPart(text: string, metadata?: MetadataMap): A2APart {
  return metadata && Object.keys(metadata).length > 0 ? { text, metadata } : { text };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Token-length floor matches the outbound CLI check, so slugs like `ai_review` stay routable.
const A2A_CREDENTIAL = /(?:^|[^\w])(?:osa2a_|ai_|osbr_)[\w-]{16,}|eyJ[\w-]*\.[\w-]+\.[\w-]+|[?&](?:access_token|token|api_key|signature)=/i;

function safePublicUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || /[\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const decoded = decodeURIComponent(value);
    return (url.protocol === "https:" || loopback) && !url.username && !url.password
      && !A2A_CREDENTIAL.test(decoded) && !/%[a-f0-9]{2}/i.test(decoded);
  } catch {
    return false;
  }
}

function safeCorrelationId(value: unknown): value is string {
  return typeof value === "string" && /^[\w.:~-]{1,512}$/.test(value) && !A2A_CREDENTIAL.test(value);
}

/** Project only caller-authorized content. Never resolve a file or fetch a URL here. */
export function projectA2APart(part: A2APart, options: A2AWireOptions = {}): A2APart {
  const format = resolveA2AWireFormat(options);
  const legacy = format === "legacy";
  if (!isRecord(part) || ["text", "data", "url", "raw", "file"].filter(key => key in part).length !== 1) {
    throw new Error("An A2A part must contain exactly one content field.");
  }
  const kind = "text" in part ? "text" : "data" in part ? "data" : "file";
  if ("kind" in part && part.kind !== kind) throw new Error("A2A part kind does not match its content.");
  if (part.metadata !== undefined && !isRecord(part.metadata)) throw new Error("Invalid A2A part metadata.");
  const metadata = part.metadata ? { metadata: part.metadata } : {};
  const file = "file" in part ? part.file : undefined;
  if ("file" in part && (!isRecord(file) || ("uri" in file) === ("bytes" in file))) {
    throw new Error("An A2A file must contain exactly one of uri or bytes.");
  }
  const mediaType = part.mediaType ?? file?.mimeType;
  const filename = part.filename ?? file?.name;
  if (mediaType !== undefined && typeof mediaType !== "string") throw new Error("Invalid A2A media type.");
  if (filename !== undefined && (typeof filename !== "string" || /[\\/\x00-\x1f]/.test(filename) || filename === "..")) {
    throw new Error("An A2A filename must not include a path.");
  }
  const fields = {
    ...metadata,
    ...(mediaType ? { mediaType } : {}),
    ...(filename ? { filename } : {}),
  };
  if ("text" in part) {
    if (typeof part.text !== "string") throw new Error("Invalid A2A text part.");
    return legacy ? { kind: "text", text: part.text, ...metadata } : { text: part.text, ...fields };
  }
  if ("data" in part) {
    if (part.data === undefined) throw new Error("Missing A2A part data.");
    return legacy ? { kind: "data", data: part.data, ...metadata } : { data: part.data, ...fields };
  }

  const url = "url" in part ? part.url : file?.uri;
  const raw = "raw" in part ? part.raw : file?.bytes;
  let content: { url: string } | { raw: string };
  if (url !== undefined) {
    if (typeof url !== "string" || !safePublicUrl(url)) throw new Error("Unsafe A2A evidence URL.");
    content = { url };
  } else if (typeof raw !== "string" || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new Error("A2A raw content must be non-empty base64.");
  } else {
    content = { raw };
  }
  if (legacy || (format === "compat" && file)) {
    return {
      ...(legacy ? { kind: "file" as const } : {}),
      file: {
        ...("url" in content ? { uri: content.url } : { bytes: content.raw }),
        ...(mediaType ? { mimeType: mediaType } : {}),
        ...(filename ? { name: filename } : {}),
      },
      ...metadata,
    };
  }
  return { ...content, ...fields };
}

export function a2aTextMessage(input: {
  role: A2ARole;
  text: string;
  messageId: string;
  contextId?: string;
  taskId?: string;
  metadata?: MetadataMap;
  wireFormat?: A2AWireFormat;
}): A2AMessage {
  return {
    role: input.role,
    parts: [projectA2APart(a2aTextPart(input.text), { wireFormat: input.wireFormat })],
    messageId: input.messageId,
    ...(input.contextId ? { contextId: input.contextId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.metadata && Object.keys(input.metadata).length > 0 ? { metadata: input.metadata } : {}),
  };
}

export function a2aTextFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) {
    return "";
  }
  return parts
    .map((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        return "";
      }
      const record = part as Record<string, unknown>;
      return typeof record.text === "string" ? record.text.trim() : "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

export function a2aTextFromMessage(message: unknown): string {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return "";
  }
  return a2aTextFromParts((message as { parts?: unknown }).parts);
}

export function a2aContextIdForInvocation(invocation: InvocationRequest, fallback = "openscout"): string {
  return invocation.conversationId
    ?? (typeof invocation.metadata?.a2aContextId === "string" ? invocation.metadata.a2aContextId : undefined)
    ?? fallback;
}

export function a2aTaskFromFlight(
  flight: FlightRecord,
  invocation?: InvocationRequest,
  options: A2AWireOptions & {
    contextId?: string;
    includeHistory?: boolean;
    timestamp?: string;
    /** Additional parts explicitly authorized for this recipient, never inferred from metadata. */
    parts?: readonly A2APart[];
    stripLocalHints?: boolean;
  } = {},
): A2ATask {
  const wireFormat = resolveA2AWireFormat(options);
  const contextId = options.contextId ?? (invocation ? a2aContextIdForInvocation(invocation, flight.id) : flight.id);
  const state = a2aTaskStateFromFlightState(flight.state);
  const timestamp = options.timestamp ?? new Date(flight.completedAt ?? Date.now()).toISOString();
  const statusText = flight.error ?? flight.summary;
  const statusMessage = statusText
    ? a2aTextMessage({
        wireFormat,
        role: "ROLE_AGENT",
        text: statusText,
        messageId: `${flight.id}:status`,
        taskId: flight.id,
        contextId,
      })
    : undefined;
  const parts = (options.parts ?? []).map(part => projectA2APart(part, { wireFormat }));
  const textIndex = parts.findIndex(part => "text" in part && part.text.trim());
  const output = (typeof flight.output === "string" && flight.output.trim())
    || (parts.length && textIndex < 0 ? flight.summary?.trim() : "");
  if (output) {
    parts.unshift(projectA2APart(a2aTextPart(output), { wireFormat }));
  } else if (parts.length) {
    if (textIndex < 0) throw new Error("A2A evidence needs a readable text answer or summary.");
    if (textIndex > 0) parts.unshift(...parts.splice(textIndex, 1));
  }
  const artifacts = parts.length
    ? [{
        artifactId: `${flight.id}:output`,
        name: "OpenScout output",
        parts,
      }]
    : undefined;
  const history: A2AMessage[] = [];
  if (options.includeHistory && invocation?.task) {
    history.push(a2aTextMessage({
      wireFormat,
      role: "ROLE_USER",
      text: invocation.task,
      messageId: invocation.messageId ?? `${invocation.id}:message`,
      contextId,
      taskId: flight.id,
    }));
    const reply = output || a2aTextFromParts(parts);
    if (reply) {
      history.push(a2aTextMessage({
        wireFormat,
        role: "ROLE_AGENT",
        text: reply,
        messageId: `${flight.id}:reply`,
        contextId,
        taskId: flight.id,
      }));
    }
  }

  const workloadId = flight.metadata?.a2aWorkloadId ?? flight.metadata?.scoutWorkloadId;
  const metadata = wireFormat === "strict" || options.stripLocalHints
    ? {
        ...(safeCorrelationId(flight.invocationId) ? { scoutInvocationId: flight.invocationId } : {}),
        ...(safeCorrelationId(workloadId) ? { scoutWorkloadId: workloadId } : {}),
      }
    : {
        scoutInvocationId: flight.invocationId,
        scoutRequesterId: flight.requesterId,
        scoutTargetAgentId: flight.targetAgentId,
        ...(flight.metadata ?? {}),
      };
  return {
    id: flight.id,
    contextId,
    status: {
      state,
      ...(statusMessage ? { message: statusMessage } : {}),
      timestamp,
    },
    ...(artifacts ? { artifacts } : {}),
    ...(history.length > 0 ? { history } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

function a2aSkillId(input: string, fallback: string): string {
  const normalized = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function strictSecurityScheme(value: unknown): A2AStrictSecurityScheme {
  if (!isRecord(value)) throw new Error("Invalid A2A security scheme.");
  if (value.type !== undefined && value.type !== "http" && value.type !== "apiKey") {
    throw new Error("Unsupported strict A2A security scheme.");
  }
  const http = value.type === "http" ? value : value.httpAuthSecurityScheme;
  const apiKey = value.type === "apiKey" ? value : value.apiKeySecurityScheme;
  if (isRecord(http) && !apiKey && typeof http.scheme === "string" && http.scheme) {
    return { httpAuthSecurityScheme: {
      scheme: http.scheme,
      ...(typeof http.bearerFormat === "string" ? { bearerFormat: http.bearerFormat } : {}),
      ...(typeof http.description === "string" ? { description: http.description } : {}),
    } };
  }
  if (isRecord(apiKey) && !http && typeof apiKey.name === "string" && apiKey.name) {
    const location = apiKey.in ?? apiKey.location;
    if (typeof location === "string" && ["header", "query", "cookie"].includes(location)) {
      return { apiKeySecurityScheme: {
        name: apiKey.name,
        location,
        ...(typeof apiKey.description === "string" ? { description: apiKey.description } : {}),
      } };
    }
  }
  throw new Error("Unsupported or incomplete strict A2A security scheme.");
}

interface A2ACardOptions extends A2AWireOptions {
  url: string;
  protocolBinding?: string;
  transport?: string;
  capabilities?: Partial<A2AAgentCapabilities>;
  exposure?: AgentExposurePolicy;
  stripLocalHints?: boolean;
}

export function a2aAgentCardFromScoutCard(
  card: ScoutAgentCard,
  options: A2ACardOptions & (
    | { wireFormat: "strict" }
    | { strict: true }
    | { protocolVersion: `1.${string}`; wireFormat?: undefined }
  ),
): A2AStrictAgentCard;
export function a2aAgentCardFromScoutCard(
  card: ScoutAgentCard,
  options: A2ACardOptions & { strict?: false } & (
    | { wireFormat: "compat" | "legacy" }
    | { protocolVersion?: `0.${string}`; wireFormat?: undefined }
  ),
): A2AAgentCard;
export function a2aAgentCardFromScoutCard(card: ScoutAgentCard, options: A2ACardOptions): A2AAgentCard | A2AStrictAgentCard;
export function a2aAgentCardFromScoutCard(card: ScoutAgentCard, options: A2ACardOptions): A2AAgentCard | A2AStrictAgentCard {
  const format = resolveA2AWireFormat(options);
  const protocolVersion = options.protocolVersion ?? (format === "legacy" ? "0.3" : A2A_PROTOCOL_VERSION);
  if (format === "legacy" && !protocolVersion.startsWith("0.")) {
    throw new Error("A legacy A2A card must advertise a pre-1.0 protocol version.");
  }
  if (format === "strict" && !safePublicUrl(options.url)) {
    throw new Error("Unsafe strict A2A interface URL.");
  }
  const effectiveExposure = options.exposure ?? card.exposure;
  const edgeScoped = Boolean(
    options.stripLocalHints
    || (effectiveExposure && isEdgeRoutableScope(effectiveExposure.scope)),
  );
  const inputModes = card.defaultInputModes?.length ? card.defaultInputModes : ["text/plain"];
  const outputModes = card.defaultOutputModes?.length ? card.defaultOutputModes : ["text/plain"];
  const skills = (card.skills?.length ? card.skills : [{
    id: "chat",
    name: "Chat",
    description: `Route messages and invocations to ${card.displayName}.`,
    tags: edgeScoped || format === "strict" ? ["openscout"] : ["openscout", card.harness],
  }]).map((skill, index) => ({
    id: skill.id?.trim() || a2aSkillId(skill.name, `skill-${index + 1}`),
    name: skill.name,
    description: skill.description ?? skill.name,
    ...(skill.tags?.length ? { tags: skill.tags } : format === "strict" ? { tags: ["openscout"] } : {}),
    ...(skill.examples?.length ? { examples: skill.examples } : {}),
    inputModes,
    outputModes,
  }));

  const defaultEdgeSecurity = edgeScoped
    ? buildScopedA2ASecuritySchemes(options.url)
    : undefined;
  const securitySchemes = card.securitySchemes ?? defaultEdgeSecurity?.securitySchemes;
  const security = card.securityRequirements
    ? card.securityRequirements.map((requirement) => Object.fromEntries(
        requirement.map((scheme) => [scheme, [] as string[]]),
      ))
    : defaultEdgeSecurity?.security;

  const includeLink = (url?: string) => url && (format !== "strict" || safePublicUrl(url));
  const common = {
    name: card.displayName,
    description: card.description ?? `OpenScout route for ${card.displayName}.`,
    ...(card.provider?.organization ? {
      provider: {
        organization: card.provider.organization,
        ...(includeLink(card.provider.url) ? { url: card.provider.url } : {}),
      },
    } : {}),
    ...(includeLink(card.documentationUrl) ? { documentationUrl: card.documentationUrl } : {}),
    defaultInputModes: inputModes,
    defaultOutputModes: outputModes,
    skills,
  };
  // Advertise only the caller-selected route, never the local card's other interfaces.
  const advertised = {
    url: options.url,
    protocolBinding: options.protocolBinding ?? "JSONRPC",
    protocolVersion,
    tenant: edgeScoped ? (effectiveExposure?.workloadId ?? card.workloadId ?? card.agentId) : card.agentId,
  };
  if (format === "strict") {
    const caps = options.capabilities;
    if (security?.some(requirement => Object.keys(requirement).some(name => !Object.hasOwn(securitySchemes ?? {}, name)))) {
      throw new Error("Strict A2A security requirement refers to a missing security scheme.");
    }
    return {
      ...common,
      version: card.version ?? "1.0.0",
      capabilities: {
        streaming: caps?.streaming ?? false,
        pushNotifications: caps?.pushNotifications ?? false,
        extendedAgentCard: !edgeScoped && (caps?.extendedAgentCard ?? true),
        ...(caps?.extensions?.length ? { extensions: caps.extensions } : {}),
      },
      supportedInterfaces: [advertised],
      ...(securitySchemes ? { securitySchemes: Object.fromEntries(
        Object.entries(securitySchemes).map(([name, scheme]) => [name, strictSecurityScheme(scheme)]),
      ) } : {}),
      ...(security ? { securityRequirements: security.map(requirement => ({
        schemes: Object.fromEntries(Object.entries(requirement).map(([name, list]) => [name, { list }])),
      })) } : {}),
    };
  }

  const metadata: MetadataMap = edgeScoped
    ? {
        ...(effectiveExposure ? {
          scoutWorkloadId: effectiveExposure.workloadId,
          scoutExposureScope: effectiveExposure.scope,
          scoutExecutionPosture: effectiveExposure.posture,
          scoutOfflineQueue: effectiveExposure.offlineQueue,
        } : card.workloadId ? { scoutWorkloadId: card.workloadId } : {}),
        scoutHandle: effectiveExposure?.slug ?? card.handle,
      }
    : {
        scoutAgentId: card.agentId,
        scoutDefinitionId: card.definitionId,
        scoutHandle: card.handle,
        scoutSelector: card.selector,
        scoutHarness: card.harness,
        scoutTransport: card.transport,
        brokerRegistered: card.brokerRegistered,
        ...(card.workloadId ? { scoutWorkloadId: card.workloadId } : {}),
        ...(effectiveExposure ? {
          scoutExposureScope: effectiveExposure.scope,
          scoutExecutionPosture: effectiveExposure.posture,
        } : {}),
        ...(card.metadata ?? {}),
      };

  return {
    ...common,
    protocolVersion,
    url: options.url,
    preferredTransport: options.transport ?? "JSONRPC",
    ...(card.version ? { version: card.version } : {}),
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: !edgeScoped,
      extendedAgentCard: !edgeScoped,
      ...options.capabilities,
    },
    supportedInterfaces: [{ ...advertised, transport: options.transport ?? "http" }],
    ...(securitySchemes ? { securitySchemes } : {}),
    ...(security ? { security } : {}),
    metadata,
  };
}

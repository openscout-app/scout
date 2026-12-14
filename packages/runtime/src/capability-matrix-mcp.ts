import {
  makeMcpToolCapabilityId,
  normalizeMcpToolsToScoutCapabilities,
  type McpServerCapabilities,
  type McpToolDefinition,
  type ScoutCapabilityDefinition,
  type ScoutCapabilityMatrixSnapshot,
  type ScoutCapabilityMatrixSource,
  type ScoutCapabilityMethod,
  type ScoutCapabilityReadiness,
  type ScoutCapabilityScope,
} from "@openscout/protocol";

export type McpListMethod = "tools/list" | "resources/list" | "prompts/list" | "events/list";
export type McpListOutcome = {
  status: "ok" | "truncated" | "failed";
  pages: number;
  returned: number;
  retained: number;
  complete: boolean;
  error?: string;
};

type HandshakeMethod = "initialize" | "server/discover";
export type McpEventDeliveryMode = "poll" | "webhook" | "stream";

const EVENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function isEventDeliveryMode(value: unknown): value is McpEventDeliveryMode {
  return value === "poll" || value === "webhook" || value === "stream";
}

/** Verified shape and advertisement, not authorization to receive or act on an event. */
export type VerifiedMcpEventDescriptor = {
  capabilityId: string;
  serverId: string;
  serverName?: string;
  protocolVersion: string;
  handshakeMethod: HandshakeMethod;
  eventName: string;
  description?: string;
  delivery: McpEventDeliveryMode[];
  inputSchema?: Record<string, unknown>;
  payloadSchema?: Record<string, unknown>;
  observedAt: number;
  scope?: ScoutCapabilityScope;
  untrustedExternalContent: true;
};

type McpListItem = { name: string; title?: string; description?: string };
export type RuntimeMcpServerDiscoveryInput = {
  kind: "mcp_server";
  serverId: string;
  serverName?: string;
  serverInfo?: { name?: string; title?: string; version?: string };
  protocolVersion: string;
  capturedAt: number;
  scope?: ScoutCapabilityScope;
  enabled: boolean;
  readiness: ScoutCapabilityReadiness;
  serverCapabilities: McpServerCapabilities;
  supportedMethods: string[];
  unsupportedCapabilities: string[];
  methodOutcomes: Partial<Record<McpListMethod, McpListOutcome>>;
  changeNotifications: {
    toolsListChanged: boolean;
    resourcesListChanged: boolean;
    resourcesSubscribe: boolean;
    promptsListChanged: boolean;
  };
  reconnect: {
    transportMode: "ephemeral_stdio_probe";
    handshakeMethod: HandshakeMethod;
    resumableSession: false;
    catalogRefreshStrategy: "explicit_rediscovery";
  };
  tools: { tools: McpToolDefinition[] };
  resources: (McpListItem & { uri: string; mimeType?: string })[];
  prompts: (McpListItem & {
    arguments?: (McpListItem & { required?: boolean })[];
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    schemaTruncated?: boolean;
  })[];
  verifiedEvents: VerifiedMcpEventDescriptor[];
};

export function mcpCapabilityId(serverId: string, kind: "resource" | "prompt" | "event", key: string): string {
  return `cap:mcp:${encodeURIComponent(serverId)}:${kind}:${encodeURIComponent(key)}`;
}

function listReadiness(input: RuntimeMcpServerDiscoveryInput, method: McpListMethod): ScoutCapabilityReadiness {
  const handshake = input.reconnect.handshakeMethod;
  const complete = input.methodOutcomes[method]?.complete;
  return {
    state: complete ? "ready" : "degraded",
    detail: complete ? `MCP server responded to ${handshake} and ${method}.` : `MCP ${method} inventory is incomplete.`,
    checkedAt: input.capturedAt,
    evidence: [{
      kind: "runtime_probe",
      ref: `mcp:${input.serverId}:${handshake}+${method}`,
      sourceId: input.serverId,
      observedAt: input.capturedAt,
      protocol: "mcp",
      protocolVersion: input.protocolVersion,
      trust: "observed",
    }],
  };
}

function readMethod(name: string): ScoutCapabilityMethod {
  return {
    name, effects: ["read"], idempotent: true,
    hints: { readOnly: true, idempotent: true, annotationsTrusted: false },
  };
}

function eventMethod(mode: McpEventDeliveryMode, event: VerifiedMcpEventDescriptor): ScoutCapabilityMethod {
  const method: ScoutCapabilityMethod = mode === "webhook"
    ? { name: "subscribe", effects: ["notify", "network"], requiresApproval: true }
    : readMethod(mode);
  return {
    ...method, inputSchema: event.inputSchema, outputSchema: event.payloadSchema,
    metadata: { delivery: mode, untrustedExternalContent: true },
  };
}

export function projectMcpServer(input: RuntimeMcpServerDiscoveryInput, defaultScope?: ScoutCapabilityScope) {
  const { serverId, serverName, protocolVersion, capturedAt, enabled } = input;
  const scope = input.scope ?? defaultScope;
  const source: ScoutCapabilityMatrixSource = {
    kind: "mcp_server", id: serverId, name: serverName, capturedAt, protocol: "mcp", protocolVersion,
    raw: {
      capabilities: input.serverCapabilities, tools: input.tools,
      resources: input.resources, prompts: input.prompts,
    },
    metadata: {
      enabled, readiness: input.readiness, serverInfo: input.serverInfo,
      supportedMethods: input.supportedMethods, unsupportedCapabilities: input.unsupportedCapabilities,
      methodOutcomes: input.methodOutcomes, changeNotifications: input.changeNotifications,
      reconnect: input.reconnect,
      verifiedEvents: input.verifiedEvents.map(event => ({ ...event, scope: event.scope ?? scope })),
    },
  };

  const capabilities = normalizeMcpToolsToScoutCapabilities({
    serverId, serverName, protocolVersion, capturedAt, scope, enabled,
    serverCapabilities: input.serverCapabilities,
    tools: input.tools,
    readiness: listReadiness(input, "tools/list"),
  });
  const truncated = new Set(input.tools.tools
    .filter(tool => tool.schemaTruncated)
    .map(tool => makeMcpToolCapabilityId(serverId, tool.name.trim())));
  for (const capability of capabilities) {
    if (truncated.has(capability.id)) {
      const method = capability.methods[0];
      method.metadata = { ...method.metadata, schemaTruncated: true };
    }
  }

  function add(
    kind: "resource" | "prompt" | "event", key: string, item: McpListItem, methods: ScoutCapabilityMethod[],
  ) {
    const readiness = listReadiness(input, `${kind}s/list`);
    capabilities.push({
      id: mcpCapabilityId(serverId, kind, key),
      name: `mcp.${serverId}.${kind}.${item.name}`,
      displayName: item.title ?? item.name, description: item.description,
      provider: "mcp", providerId: serverId, scope, enabled, methods, readiness,
      enforcement: { level: "mcp_server", trust: "advisory" },
      provenance: {
        sourceKind: "mcp_server", sourceId: serverId, sourceName: serverName,
        capturedAt, protocol: "mcp", protocolVersion, evidence: readiness.evidence,
      },
    });
  }
  for (const resource of input.resources) {
    add("resource", resource.uri, resource, [{
      ...readMethod("read"), metadata: { uri: resource.uri, mimeType: resource.mimeType },
    }]);
  }
  for (const prompt of input.prompts) {
    add("prompt", prompt.name, prompt, [{
      ...readMethod("get"), inputSchema: prompt.inputSchema, outputSchema: prompt.outputSchema,
      metadata: { arguments: prompt.arguments, schemaTruncated: prompt.schemaTruncated },
    }]);
  }
  for (const event of input.verifiedEvents) {
    add("event", event.eventName, { name: event.eventName, description: event.description },
      event.delivery.map(mode => eventMethod(mode, event)));
  }
  return { source, capabilities };
}

type EventFilter = { serverId?: string; requiredDelivery?: McpEventDeliveryMode };

function matchingEvents(snapshot: ScoutCapabilityMatrixSnapshot, filter: EventFilter, requireComplete: boolean) {
  const capabilities = new Map(snapshot.capabilities.map(capability => [capability.id, capability]));
  const matches: VerifiedMcpEventDescriptor[] = [];
  // Sources are append-ordered evidence. A later disable, failed probe, or
  // advertisement without events must not resurrect an earlier descriptor.
  const latest = new Map<string, ScoutCapabilityMatrixSource>();
  for (const source of snapshot.sources) {
    if (source.kind === "mcp_server") latest.set(source.id, source);
    else if (source.kind === "runtime_probe" && source.id.startsWith("mcp:")) latest.delete(source.id.slice(4));
  }
  for (const source of latest.values()) {
    if (filter.serverId !== undefined && source.id !== filter.serverId) continue;
    const metadata = source.metadata as Partial<RuntimeMcpServerDiscoveryInput> | undefined;
    if (metadata?.enabled !== true || !Array.isArray(metadata.verifiedEvents) ||
        metadata.readiness?.state === "disabled" || metadata.readiness?.state === "missing") continue;
    const outcome = metadata.methodOutcomes?.["events/list"];
    if (!outcome || (requireComplete && !outcome.complete)) continue;
    for (const event of metadata.verifiedEvents) {
      if (!event || typeof event !== "object" || event.serverId !== source.id || event.untrustedExternalContent !== true ||
          typeof event.eventName !== "string" || !EVENT_NAME.test(event.eventName) ||
          event.capabilityId !== mcpCapabilityId(source.id, "event", event.eventName) ||
          typeof event.protocolVersion !== "string" || !event.protocolVersion.trim() ||
          (event.handshakeMethod !== "initialize" && event.handshakeMethod !== "server/discover") ||
          !Array.isArray(event.delivery) || !event.delivery.length || !event.delivery.every(isEventDeliveryMode) ||
          (filter.requiredDelivery !== undefined && (!isEventDeliveryMode(filter.requiredDelivery) || !event.delivery.includes(filter.requiredDelivery)))) continue;
      const capability = capabilities.get(event.capabilityId);
      if (!capability?.enabled || capability.provider !== "mcp" || capability.providerId !== source.id ||
          capability.readiness.state === "disabled" || capability.readiness.state === "missing") continue;
      matches.push(event);
    }
  }
  return matches;
}

export function listVerifiedMcpEventDescriptors(
  snapshot: ScoutCapabilityMatrixSnapshot, filter: EventFilter = {},
): VerifiedMcpEventDescriptor[] {
  return structuredClone(matchingEvents(snapshot, filter, false));
}

export function selectVerifiedMcpEventDescriptor(
  snapshot: ScoutCapabilityMatrixSnapshot,
  query: { serverId: string; eventName?: string; requiredDelivery?: McpEventDeliveryMode },
): VerifiedMcpEventDescriptor | null {
  if (!query.serverId.trim()) return null;
  const matches = matchingEvents(snapshot, query, query.eventName === undefined)
    .filter(event => query.eventName === undefined || event.eventName === query.eventName);
  return matches.length === 1 ? structuredClone(matches[0]) : null;
}

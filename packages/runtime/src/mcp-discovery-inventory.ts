import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import type { McpServerCapabilities, McpToolAnnotations } from "@openscout/protocol";
import {
  mcpCapabilityId,
  type McpEventDeliveryMode,
  type McpListMethod,
  type McpListOutcome,
  type RuntimeMcpServerDiscoveryInput,
} from "./capability-matrix-mcp.js";
import type { DiscoverMcpServersOptions, McpDiscoveryJsonRpcTransport } from "./mcp-discovery.js";

const EVENTS = "io.modelcontextprotocol/events";
export const clientCapabilities = { extensions: { [EVENTS]: {} } };

// The stateless wire requires both fields on *each* request, not just discovery.
export function modernMeta(version: string) {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
  };
}

type Fields = Record<string, unknown>;
type Inventory = RuntimeMcpServerDiscoveryInput;
type Warn = (message: string) => void;

export function isObject(value: unknown): value is Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function limit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export function reason(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 512);
}

export function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const sliced = value.slice(0, max);
  return sliced.trim() ? sliced : undefined;
}

function identifier(value: unknown, max = 200): string | undefined {
  const id = typeof value === "string" ? value.trim() : "";
  // Only well-formed identifiers can be encoded in stable capability IDs.
  return id && id.length <= max && !/[\uD800-\uDFFF]/u.test(id) ? id : undefined;
}

function advertised(value: unknown): boolean {
  return value === true || isObject(value);
}

export function readAdvertisement(value: unknown) {
  const caps = isObject(value) ? value : {};
  const extensions = isObject(caps.extensions) ? caps.extensions : {};
  const unsupported = Object.keys(caps)
    .filter(key => !["tools", "resources", "prompts", "extensions"].includes(key) && advertised(caps[key]));
  for (const key of Object.keys(extensions)) {
    if (key !== EVENTS && advertised(extensions[key])) unsupported.push(`extensions.${key}`);
  }

  // Project only capability bits used by the registry. Unknown blobs must not
  // get multiplied into the metadata of every tool in the persisted snapshot.
  const serverCapabilities: McpServerCapabilities = {};
  for (const key of ["tools", "resources", "prompts"] as const) {
    const flag = caps[key];
    if (flag === true) serverCapabilities[key] = true;
    else if (isObject(flag)) serverCapabilities[key] = {
      ...(typeof flag.listChanged === "boolean" && { listChanged: flag.listChanged }),
      ...(key === "resources" && typeof flag.subscribe === "boolean" && { subscribe: flag.subscribe }),
    };
  }
  if (advertised(extensions[EVENTS])) serverCapabilities.extensions = { [EVENTS]: {} };
  const changeNotifications = {
    toolsListChanged: isObject(caps.tools) && caps.tools.listChanged === true,
    resourcesListChanged: isObject(caps.resources) && caps.resources.listChanged === true,
    resourcesSubscribe: isObject(caps.resources) && caps.resources.subscribe === true,
    promptsListChanged: isObject(caps.prompts) && caps.prompts.listChanged === true,
  };
  return {
    serverCapabilities, changeNotifications,
    unsupportedCapabilities: [...new Set(unsupported)].sort().slice(0, 32).map(key => key.slice(0, 256)),
  };
}

// A small JSON string can still be thousands of levels deep. The matrix has
// to survive a cache round trip and a structured clone on both Node and Bun.
function jsonWithinDepth(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (depth >= 64 || (!Array.isArray(value) && !isObject(value))) return false;
  return Object.values(value).every(child => jsonWithinDepth(child, depth + 1));
}

function boundedJson(value: unknown, maxBytes: number): boolean {
  try {
    return jsonWithinDepth(value) && Buffer.byteLength(JSON.stringify(value)) <= maxBytes;
  } catch {
    return false;
  }
}

function validSchema(value: unknown, maxBytes: number): value is Fields {
  return isObject(value) && boundedJson(value, maxBytes);
}

function description(item: Fields) {
  return { title: text(item.title, 256), description: text(item.description, 2048) };
}

function annotations(value: unknown): McpToolAnnotations | undefined {
  if (!isObject(value)) return undefined;
  const result: McpToolAnnotations = { title: text(value.title, 256) };
  for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  return result;
}

function promptArguments(value: unknown, warn: Warn) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64 || !boundedJson(value, 16_384)) {
    warn("ignored invalid or oversized prompt arguments");
    return undefined;
  }
  return value.flatMap(arg => {
    const name = isObject(arg) && identifier(arg.name);
    if (!name) {
      warn("ignored invalid prompt argument");
      return [];
    }
    return [{ name, ...description(arg), required: arg.required === true }];
  });
}

/** One bounded paginator for the four inventory RPCs. Execution methods are never sent here. */
export async function readInventory(
  input: Inventory, transport: McpDiscoveryJsonRpcTransport, options: DiscoverMcpServersOptions, warnings: string[],
) {
  const { serverCapabilities, supportedMethods, reconnect, protocolVersion, serverId } = input;
  const meta = reconnect.handshakeMethod === "server/discover" ? modernMeta(protocolVersion) : undefined;
  const maxSchemaBytes = limit(options.maxSchemaBytes, 16_384);
  let remaining = limit(options.maxItemsPerServer, 500);

  async function list<T>(
    collection: "tools" | "resources" | "prompts" | "events",
    parse: (item: Fields, key: string, warn: Warn) => T | undefined,
  ): Promise<T[]> {
    const method: McpListMethod = `${collection}/list`;
    const pageCap = limit(collection === "tools" ? options.maxToolListPages : undefined, limit(options.maxPagesPerMethod, 10));
    const itemCap = Math.min(remaining, limit(options.maxItemsPerMethod, 200));
    const outcome: McpListOutcome = { status: "ok", pages: 0, returned: 0, retained: 0, complete: false };
    const issues = new Set<string>();
    const seenCursors = new Set<string>();
    const seenKeys = new Set<string>();
    const items = new Map<string, T>();
    let cursor: string | undefined;

    try {
      while (true) {
        if (outcome.pages >= pageCap || items.size >= itemCap) {
          issues.add(outcome.pages >= pageCap ? "page limit reached" : "item limit reached");
          break;
        }
        const params = meta ? { _meta: meta, ...(cursor && { cursor }) } : cursor ? { cursor } : undefined;
        const page = await transport.request(method, params);
        if (!isObject(page)) throw new Error(`Invalid ${method} result.`);
        const entries = page[collection];
        if (!Array.isArray(entries)) throw new Error(`Expected a ${collection} array.`);
        outcome.pages++;
        outcome.returned += entries.length;
        const room = itemCap - items.size;
        for (const entry of entries.slice(0, room)) {
          const key = isObject(entry) && (collection === "resources" ? identifier(entry.uri, 512) : identifier(entry.name));
          if (!key) {
            issues.add("skipped invalid identifier");
            continue;
          }
          if (seenKeys.has(key)) {
            // A repeated event name cannot uniquely identify a Hub source.
            if (collection === "events") items.delete(key);
            issues.add("duplicate identifier");
            continue;
          }
          seenKeys.add(key);
          const item = parse(entry, key, issue => issues.add(issue));
          if (item) items.set(key, item);
        }
        if (entries.length > room) {
          issues.add("item limit reached");
          break;
        }
        const next = page.nextCursor;
        if (next === undefined) {
          outcome.complete = outcome.returned === items.size;
          break;
        }
        if (typeof next !== "string" || !next.trim() || next.length > 1024 || seenCursors.has(next)) {
          issues.add("invalid or repeated cursor");
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
      if (!outcome.complete) outcome.status = "truncated";
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      outcome.status = "failed";
      outcome.error = reason(error);
      issues.add(outcome.error);
    }
    outcome.retained = items.size;
    input.methodOutcomes[method] = outcome;
    remaining -= items.size;
    if (issues.size) {
      const label = outcome.status === "ok" ? "" : ` ${outcome.status}`;
      warnings.push(redactSecrets(`MCP server ${serverId} ${method}${label}: ${[...issues].join("; ")}`));
    }
    return [...items.values()];
  }

  function schemas(item: Fields, warn: Warn) {
    const result: { inputSchema?: Fields; outputSchema?: Fields; schemaTruncated?: boolean } = {};
    for (const key of ["inputSchema", "outputSchema"] as const) {
      if (item[key] === undefined) continue;
      if (validSchema(item[key], maxSchemaBytes)) result[key] = item[key];
      else {
        result.schemaTruncated = true;
        warn(`omitted invalid or oversized ${key}`);
      }
    }
    return result;
  }

  if (serverCapabilities.tools) {
    supportedMethods.push("tools/list", "tools/call");
    input.tools.tools = await list("tools", (item, name, warn) => ({
      name, ...description(item), ...schemas(item, warn), annotations: annotations(item.annotations),
      ...(Array.isArray(item.icons) && boundedJson(item.icons, 16_384) && { icons: item.icons }),
      ...(isObject(item._meta) && boundedJson(item._meta, 16_384) && { _meta: item._meta }),
    }));
  }
  if (serverCapabilities.resources) {
    supportedMethods.push("resources/list", "resources/read");
    if (input.changeNotifications.resourcesSubscribe) supportedMethods.push("resources/subscribe", "resources/unsubscribe");
    input.resources = await list("resources", (item, uri) => ({
      uri, name: identifier(item.name) ?? uri, ...description(item), mimeType: text(item.mimeType, 256),
    }));
  }
  if (serverCapabilities.prompts) {
    supportedMethods.push("prompts/list", "prompts/get");
    input.prompts = await list("prompts", (item, name, warn) => ({
      name, ...description(item), ...schemas(item, warn), arguments: promptArguments(item.arguments, warn),
    }));
  }
  if (isObject(serverCapabilities.extensions) && advertised(serverCapabilities.extensions[EVENTS])) {
    supportedMethods.push("events/list");
    input.verifiedEvents = await list("events", (item, eventName, warn) => {
      const delivery = (["poll", "webhook", "stream"] as const)
        .filter(mode => Array.isArray(item.delivery) && item.delivery.includes(mode));
      const { inputSchema, payloadSchema } = item;
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(eventName) || !delivery.length ||
          (inputSchema !== undefined && !validSchema(inputSchema, maxSchemaBytes)) ||
          (payloadSchema !== undefined && !validSchema(payloadSchema, maxSchemaBytes))) {
        warn("skipped invalid event name, delivery or schema");
        return undefined;
      }
      return {
        capabilityId: mcpCapabilityId(serverId, "event", eventName),
        serverId, serverName: input.serverName, protocolVersion, handshakeMethod: reconnect.handshakeMethod,
        eventName, description: text(item.description, 2048), delivery, inputSchema, payloadSchema,
        observedAt: input.capturedAt, scope: input.scope, untrustedExternalContent: true,
      };
    });
    const modes = new Set<McpEventDeliveryMode>(input.verifiedEvents.flatMap(event => event.delivery));
    if (modes.has("poll")) supportedMethods.push("events/poll");
    if (modes.has("webhook")) supportedMethods.push("events/subscribe", "events/unsubscribe");
    if (modes.has("stream")) supportedMethods.push("events/stream");
  }
  if (Object.values(input.methodOutcomes).some(outcome => !outcome.complete)) {
    input.readiness.state = "degraded";
    input.readiness.detail = "One or more advertised MCP inventories are incomplete.";
  }
}

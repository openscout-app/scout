import { SCOUT_APP_VERSION } from "../../lib/shared/product.ts";
import { resolveOpenScoutStateDirectory } from "@openscout/runtime/config";
import { CallToolResultSchema, ListToolsResultSchema, GetPromptResultSchema, ListPromptsResultSchema,
  ListResourcesResultSchema, ListResourceTemplatesResultSchema, ReadResourceResultSchema } from "@modelcontextprotocol/core";
import { createMcpHandler, readRequestBody, Server, ProtocolError } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { waitForStdioServerClosure } from "./stdio-server-lifecycle.ts";
import { MCP_EVENTS_PROTOCOL, type McpEventDelivery, type McpEventPrincipal } from "@openscout/protocol";
import { eventsKeyFile, isLoopbackProofOrigin, loopbackProofHeaders, readLoopbackKey, McpEventError, postWebhook, webhookHeaders, type LocalEventPrincipal, type WebhookPost } from "@openscout/runtime/client";
import * as z from "zod/v4";

export type EventBrokerCall = (body: Record<string, unknown>) => Promise<unknown>;

type Reader = McpEventPrincipal | LocalEventPrincipal;
type ToolEndpoint = Pick<McpServer, "connect" | "close">;

function eventCall(principal: Reader, broker: EventBrokerCall, method: string, params: unknown = {}) {
  return broker({ operation: principal.kind === "local_process" ? "local" : "rpc", principal, method, params });
}

async function connectTools(legacy: ToolEndpoint) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "scout-mcp-compatibility", version: "1.0.0" });
  await legacy.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

/** Use the same v2 protocol adapter for stdio, local HTTP and the mesh
 * bridge. Keep the local catalogs and instructions from the v1 endpoint. */
function protocolServer(principal: Reader, client: Client, broker: EventBrokerCall, modern = true) {
  const local = principal.kind === "local_process";
  const catalog = local ? client.getServerCapabilities() : undefined;
  const capabilities = {
    tools: {},
    ...(catalog?.resources ? { resources: {} } : {}),
    ...(catalog?.prompts ? { prompts: {} } : {}),
    ...(!local ? { events: {} } : {}),
    ...(modern ? { extensions: { "io.modelcontextprotocol/events": {} } } : {}),
  };
  const server = new Server({ name: "openscout", version: SCOUT_APP_VERSION }, {
    capabilities, instructions: local ? client.getInstructions() : undefined,
    ...(modern ? { supportedProtocolVersions: [MCP_EVENTS_PROTOCOL] } : {}),
  });
  server.setRequestHandler("tools/list", async (request) => ListToolsResultSchema.parse(await client.listTools(request.params)));
  server.setRequestHandler("tools/call", async (request, ctx) => CallToolResultSchema.parse(await client.callTool(
    request.params, undefined, { signal: ctx.mcpReq.signal, ...(local ? { timeout: 3_600_000 } : {}) },
  )));
  if (catalog?.resources) {
    server.setRequestHandler("resources/list", async r => ListResourcesResultSchema.parse(await client.listResources(r.params)));
    server.setRequestHandler("resources/templates/list", async r => ListResourceTemplatesResultSchema.parse(await client.listResourceTemplates(r.params)));
    server.setRequestHandler("resources/read", async r => ReadResourceResultSchema.parse(await client.readResource(r.params)));
  }
  if (catalog?.prompts) {
    server.setRequestHandler("prompts/list", async r => ListPromptsResultSchema.parse(await client.listPrompts(r.params)));
    server.setRequestHandler("prompts/get", async r => GetPromptResultSchema.parse(await client.getPrompt(r.params)));
  }
  if (!modern) return server;
  const methods = ["events/list", "events/subscribe", "events/unsubscribe", "events/poll"];
  if (!local) methods.push("events/stream");
  for (const method of methods) {
    server.setRequestHandler(method, { params: z.record(z.string(), z.unknown()) }, async (params) => {
      try { return await eventCall(principal, broker, method, params) as Record<string, unknown>; }
      catch (error) {
        if (error instanceof McpEventError) throw new ProtocolError(error.code, error.message, error.data);
        throw new ProtocolError(-32603, "Scout event service is unavailable");
      }
    });
  }
  return server;
}

export async function serveEventStdio(principal: LocalEventPrincipal, createLegacy: () => McpServer, broker: EventBrokerCall) {
  // No key, disabled/older broker, or denied discovery: keep the original
  // stdio server, including its legacy notifications, fully intact.
  try { await eventCall(principal, broker, "events/list"); }
  catch { return false; }
  const legacy = createLegacy();
  const client = await connectTools(legacy);
  const transport = new StdioServerTransport();
  const server = serveStdio(({ era }) => protocolServer(principal, client, broker, era === "modern"), { transport, maxSubscriptions: 0 });
  try { await waitForStdioServerClosure({ server, transport }); }
  finally { await server.close(); await client.close(); await legacy.close(); }
  return true;
}

export async function createModernScoutHandler(principal: Reader, legacy: ToolEndpoint, broker: EventBrokerCall) {
  const client = await connectTools(legacy);
  const handler = createMcpHandler(async ({ requestInfo }) => {
    // Refuse discovery while the broker feature is unavailable instead of advertising partial support.
    if (principal.kind !== "local_process" || requestInfo?.headers.get("mcp-method") === "server/discover") {
      await eventCall(principal, broker, "events/list");
    }
    return protocolServer(principal, client, broker);
  }, { legacy: "reject", responseMode: principal.kind === "local_process" ? "auto" : "json", maxSubscriptions: 0, maxRequestBodySize: 256 * 1024 });
  // SDK 2.3 checks core routing headers. SEP-3415 also binds Mcp-Name to the event name.
  async function fetchEventRequest(request: Request) {
    const method = request.headers.get("mcp-method");
    if (!["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"].includes(method ?? "")) return handler.fetch(request);
    const body = await readRequestBody(request, 256 * 1024);
    if (body.tooLarge) return new Response(null, { status: 413 });
    let rpc;
    try { rpc = JSON.parse(body.text); }
    catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, { status: 400 }); }
    if (rpc?.method === method && typeof rpc.params?.name === "string" && request.headers.get("mcp-name") !== rpc.params.name) {
      return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32020, message: "Mcp-Name must match the event name" } }, { status: 400 });
    }
    const response = await handler.fetch(request, { parsedBody: rpc });
    // A bounded SSE page uses the same authenticated SDK path as a poll.
    // Reconnect with the subscription id; the broker owns the read cursor.
    if (method !== "events/stream" || !request.headers.get("accept")?.includes("text/event-stream") || !response.ok) return response;
    const data = JSON.stringify(await response.json());
    return new Response("event: message\ndata: " + data + "\n\n", {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
    });
  }
  return { fetch: fetchEventRequest, async close() { await handler.close(); await client.close(); await legacy.close(); } };
}

export function eventBrokerClient(brokerUrl: string, directory = resolveOpenScoutStateDirectory()): EventBrokerCall {
  return async (body) => {
    const url = new URL("/v1/mcp-events", brokerUrl);
    if (!isLoopbackProofOrigin(url)) throw new Error("MCP events require a direct local broker");
    const text = JSON.stringify(body);
    const proof = loopbackProofHeaders(readLoopbackKey(eventsKeyFile(directory)), "mcp-events", { method: "POST", path: url.pathname, body: text });
    const response = await fetch(url, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json", ...proof }, body: text, signal: AbortSignal.timeout(body.operation === "local" && body.method === "events/list" ? 1500 : 20_000),
    });
    const payload = await response.json() as { result?: unknown; error?: { code?: number; message?: string; data?: Record<string, unknown> } };
    if (!response.ok) throw new Error("Scout event service is unavailable");
    if (payload.error) throw new McpEventError(payload.error.code ?? -32603, payload.error.message ?? "Scout event service error", payload.error.data);
    return payload.result;
  };
}

export async function deliverMcpEvent(job: McpEventDelivery, authorize: (principal: McpEventPrincipal) => Promise<boolean>, post: WebhookPost = postWebhook, prepare: (job: McpEventDelivery, revoked: boolean) => Promise<McpEventDelivery | null> = async (job, revoked) => revoked ? null : job) {
  const revoked = !await authorize(job.principal);
  const current = await prepare(job, revoked);
  // A bridge can briefly run ahead of the runtime during an upgrade.
  if (revoked && (!current || JSON.parse(current.body).type !== "terminated")) return { status: 403, revoked: true };
  if (!current) return { status: 0, revoked: false };
  const response = await post(current.url, current.body, webhookHeaders(current.id, current.subscriptionId, current.body, current.secret, current.previousSecret));
  return { status: response.status, revoked: false };
}

/** One leased job at a time. A crashed worker leaves a recoverable broker lease. */
export function startMcpEventDeliveryWorker(options: { relayUrl: string; token: string; broker: EventBrokerCall; log: (message: string) => void }) {
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> = Promise.resolve();
  const check = async (principal?: McpEventPrincipal) => {
    const url = new URL(options.relayUrl);
    url.pathname = "/v1/mcp/events/authorize";
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify({ principal }), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Event authorization check unavailable");
    return await response.json() as { ownerKey: string; node: string; authorized: boolean };
  };
  let scope: { ownerKey: string; node: string } | undefined;
  let failed = false;
  const tick = async () => {
    if (closed) return;
    try {
      scope ??= await check();
      const job = await options.broker({ operation: "claim", ownerKey: scope.ownerKey, node: scope.node }) as McpEventDelivery | null;
      if (job && !closed) {
        let result: { status: number; revoked: boolean };
        try {
          result = await deliverMcpEvent(job, async (p) => (await check(p)).authorized, postWebhook,
            async (_, revoked) => closed ? null : await options.broker({ operation: "prepare", id: job.id, lease: job.lease, ...(revoked ? { revoked } : {}) }) as McpEventDelivery | null);
        }
        catch { result = { status: 503, revoked: false }; }
        await options.broker({ operation: "settle", id: job.id, lease: job.lease, ...result });
      }
      failed = false;
    } catch {
      if (!failed) options.log("bridge: MCP event delivery unavailable; retained jobs will retry");
      failed = true; scope = undefined;
    }
    if (!closed) timer = setTimeout(() => { active = tick(); }, failed ? 10_000 : 1000);
  };
  active = tick();
  return { async close() { closed = true; clearTimeout(timer); await active; } };
}

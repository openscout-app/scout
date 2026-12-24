import manifest from "../package.json";
import { isLoopbackProofOrigin } from "@openscout/runtime/loopback-proof";
import {
  BRIDGE_CLOSE_CREDENTIAL_EXPIRED, BRIDGE_CLOSE_CREDENTIAL_REVOKED, BRIDGE_CLOSE_REPLACED,
  BRIDGE_INVENTORY_PATH, BridgeInventoryWindow, MAX_BRIDGE_FRAME_BYTES, MAX_BRIDGE_INVENTORY_BYTES,
  classifyTerminalBridgeClose, mcpCatalogStamp, readNamedBridgeAuthFailure, readHostInventorySummary,
  refineHandshakeAuthClose, terminalBridgeCloseFromAuthFailure, type TerminalBridgeClose,
} from "@openscout/protocol";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { createModernScoutHandler, eventBrokerClient, startMcpEventDeliveryWorker } from "./mcp-events.ts";
import { principalSchema as mcpEventPrincipalSchema } from "./identity.ts";
import { CoreHttpAdapter, selectCoreTools } from "./core-http-mcp.ts";
import { RuntimeHttpClient } from "./http-client.ts";
import type { McpEventPrincipal } from "@openscout/protocol";
import { SCOUT_MCP_CORE_TOOL_NAMES } from "@openscout/protocol";

import { watchMailboxNotifications } from "./mailbox-notifications.ts";

export interface McpBridgeBoundEnvelope {
  v: 1;
  kind: "mcp_request" | "mcp_cancel" | "bridge_inventory";
  id: string;
  agent?: string;
  principal?: McpEventPrincipal;
  headers?: Record<string, string>;
  payload?: string;
}

export interface McpWorkerBoundEnvelope {
  v: 1;
  kind: "mcp_response" | "mcp_accepted" | "mcp_error" | "mcp_notify" | "bridge_ping" | "bridge_hello";
  id: string;
  agent?: string;
  payload?: string;
  status?: number;
  message?: string;
  cliVersion?: string;
  catalogDigest?: string;
  toolCount?: number;
}

export const SCOUT_MCP_CORE_TOOLS = SCOUT_MCP_CORE_TOOL_NAMES;

export function parseBridgeBoundEnvelope(data: unknown): McpBridgeBoundEnvelope | null {
  if (typeof data !== "string" || Buffer.byteLength(data) > MAX_BRIDGE_FRAME_BYTES) return null;
  try {
    const parsed = JSON.parse(data) as Partial<McpBridgeBoundEnvelope>;
    if (parsed.v !== 1 || typeof parsed.id !== "string" || parsed.id.length > 256) return null;
    if (parsed.kind !== "mcp_request" && parsed.kind !== "mcp_cancel" && parsed.kind !== "bridge_inventory") return null;
    if (parsed.kind === "bridge_inventory"
      && (!parsed.id || Buffer.byteLength(data) > MAX_BRIDGE_INVENTORY_BYTES || typeof parsed.agent !== "string"
        || !parsed.agent.trim() || Object.keys(parsed).some(k => !["v", "kind", "id", "principal", "agent"].includes(k)))) return null;
    return {
      v: 1,
      kind: parsed.kind,
      id: parsed.id,
      agent: typeof parsed.agent === "string" ? parsed.agent : undefined,
      payload: typeof parsed.payload === "string" ? parsed.payload : undefined,
      ...(parsed.principal && mcpEventPrincipalSchema.safeParse(parsed.principal).success ? { principal: parsed.principal } : {}),
      ...(parsed.headers && typeof parsed.headers === "object" ? { headers: Object.fromEntries(Object.entries(parsed.headers).filter(([key, value]) =>
        typeof value === "string" && (key.startsWith("mcp-") || key === "accept"))) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Server-side MCP Transport fed by relay envelopes instead of a socket the
 * SDK owns. Each inbound JSON-RPC request is tagged with its relay envelope
 * id so the eventual response can be routed back to the exact HTTP request
 * waiting at the Worker.
 */
export class MeshRelayServerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private emitEnvelope: (envelope: McpWorkerBoundEnvelope) => void = () => {};
  private readonly envelopeIdByRequestId = new Map<string | number, string>();

  bindEmitter(emit: (envelope: McpWorkerBoundEnvelope) => void): void {
    this.emitEnvelope = emit;
  }

  async start(): Promise<void> {}

  deliver(envelope: McpBridgeBoundEnvelope): void {
    if (envelope.kind === "mcp_cancel") {
      for (const [requestId, envelopeId] of this.envelopeIdByRequestId) {
        if (envelopeId === envelope.id) {
          this.onmessage?.({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
          this.envelopeIdByRequestId.delete(requestId);
        }
      }
      return;
    }

    if (!envelope.payload) {
      this.emitEnvelope({ v: 1, kind: "mcp_error", id: envelope.id, status: 400, message: "empty payload" });
      return;
    }

    let message: JSONRPCMessage;
    try {
      message = JSON.parse(envelope.payload) as JSONRPCMessage;
    } catch {
      this.emitEnvelope({ v: 1, kind: "mcp_error", id: envelope.id, status: 400, message: "invalid JSON-RPC payload" });
      return;
    }

    const record = message as { id?: string | number; method?: string };
    const isRequest = record.method !== undefined && record.id !== undefined;
    if (isRequest && record.id !== undefined) {
      if (this.envelopeIdByRequestId.has(record.id)) {
        this.emitEnvelope({ v: 1, kind: "mcp_error", id: envelope.id, status: 409, message: "request ID already active" });
        return;
      }
      this.envelopeIdByRequestId.set(record.id, envelope.id);
    } else {
      this.emitEnvelope({ v: 1, kind: "mcp_accepted", id: envelope.id });
    }

    try {
      this.onmessage?.(message);
    } catch (error) {
      if (isRequest && record.id !== undefined) {
        this.envelopeIdByRequestId.delete(record.id);
      }
      this.emitEnvelope({
        v: 1,
        kind: "mcp_error",
        id: envelope.id,
        status: 500,
        message: "handler failure",
      });
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const record = message as { id?: string | number; method?: string };
    if (record.id === undefined) {
      // Server-initiated notification: route to the relay's push stream so
      // a GET SSE listener (2025-era transport) receives it.
      this.emitEnvelope({
        v: 1,
        kind: "mcp_notify",
        id: crypto.randomUUID(),
        payload: JSON.stringify(message),
      });
      return;
    }
    const envelopeId = this.envelopeIdByRequestId.get(record.id);
    if (!envelopeId) {
      if (record.method !== undefined) {
        // Server-initiated request (sampling/elicitation): unsupported here.
        this.onerror?.(new Error(`mesh bridge cannot deliver server-initiated request ${String(record.method)}`));
      }
      return;
    }
    this.envelopeIdByRequestId.delete(record.id);
    this.emitEnvelope({
      v: 1,
      kind: "mcp_response",
      id: envelopeId,
      payload: JSON.stringify(message),
    });
  }

  async close(): Promise<void> {
    this.envelopeIdByRequestId.clear();
    this.onclose?.();
  }
}

export { BRIDGE_CLOSE_CREDENTIAL_EXPIRED, BRIDGE_CLOSE_CREDENTIAL_REVOKED, BRIDGE_CLOSE_REPLACED, classifyTerminalBridgeClose };
export type TerminalBridgeCloseInfo = TerminalBridgeClose;

export interface ScoutMeshMcpBridgeOptions {
  relayUrl: string;
  token: string;
  /** Fallback identity for envelopes that carry no agent (dev/back-compat). */
  senderId: string;
  currentDirectory: string;
  toolNames: string[];
  client: RuntimeHttpClient;
  eventsEnabled?: boolean;
  onGeneration?: (generation: {node:string; version:string; digest:string; connectedSince:number; bridgeEpoch:number} | null) => void;
  /** Version string advertised to the hosted relay via query params and `bridge_hello`. */
  cliVersion?: string;
  /** Override for the 16-hex `mcp:core` catalog digest; defaults to `computeCoreToolCatalogDigest()`. */
  catalogDigest?: string;
  log?: (line: string) => void;
  /** Called once when the relay closes the bridge permanently (4001 replaced, 4003 revoked, 4006 expired, or 401 handshake). */
  onTerminalClose?: (info: TerminalBridgeCloseInfo) => void;
}

export interface ScoutMeshMcpBridgeHandle {
  close(): Promise<void>;
}

const RECONNECT_MAX_DELAY_MS = 30_000;
const MAX_IDENTITY_INSTANCES = 16;
// The relay's Durable Object can lose the socket without a close frame
// reaching either side (idle eviction, NAT drop). Pings keep the tunnel
// non-idle; a silent relay past the stale window forces a reconnect.
const BRIDGE_PING_INTERVAL_MS = 20_000;
const BRIDGE_STALE_MS = 60_000;

export type BridgeHelloMetadata = {
  cliVersion?: string;
  catalogDigest?: string;
  toolCount?: number;
};

/** The token rides in the Authorization header only: URLs end up in proxy and access logs. */
export function resolveBridgeWebSocketUrl(relayUrl: string, meta?: BridgeHelloMetadata): string {
  const url = new URL(relayUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  if (!url.pathname.endsWith("/bridge")) {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/bridge`;
  }
  url.searchParams.delete("access_token");
  if (meta?.cliVersion?.trim()) url.searchParams.set("cliVersion", meta.cliVersion.trim());
  if (meta?.catalogDigest?.trim()) url.searchParams.set("catalogDigest", meta.catalogDigest.trim());
  if (typeof meta?.toolCount === "number" && Number.isFinite(meta.toolCount)) {
    url.searchParams.set("toolCount", String(meta.toolCount));
  }
  return url.toString();
}

export async function startScoutMeshMcpBridge(
  options: ScoutMeshMcpBridgeOptions,
): Promise<ScoutMeshMcpBridgeHandle> {
  const log = (line: string) => options.log?.(new Date().toISOString() + " " + line);
  let previous = "";
  const transition = (state: string, line: string) => {
    if (state === previous) return;
    previous = state;
    if (state !== "connected") options.onGeneration?.(null);
    log(line);
  };
  const tools = selectCoreTools(options.toolNames);

  let socket: WebSocket | null = null;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  const heartbeatTimers = new Set<ReturnType<typeof setInterval>>();

  const sendRaw = (envelope: McpWorkerBoundEnvelope) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      const encoded = JSON.stringify(envelope);
      if (Buffer.byteLength(encoded) <= 4 * 1024 * 1024) socket.send(encoded);
      else socket.send(JSON.stringify({ v: 1, kind: "mcp_error", id: envelope.id, status: 413, message: "response too large" }));
    } else {
      log(`bridge: dropped ${envelope.kind} for ${envelope.id} (socket not open)`);
    }
  };

  // One MCP server instance per remote agent identity: the identity from
  // the envelope is pinned as the Scout sender for every call that
  // instance serves, and its notifications route back to that identity's
  // push stream.
  const instances = new Map<string, Promise<{ server: { close(): Promise<void> }; transport: MeshRelayServerTransport }>>();
  const getOrCreateInstance = async (principal: McpEventPrincipal) => {
    const agent = principal.agentId;
    const key = principalKey(principal);
    const existing = instances.get(key);
    if (existing) return existing;
    if (instances.size >= MAX_IDENTITY_INSTANCES) {
      return null;
    }
    const pending = (async () => {
    const transport = new MeshRelayServerTransport();
    transport.bindEmitter((envelope) => {
      sendRaw(envelope.kind === "mcp_notify" ? { ...envelope, agent } : envelope);
    });
    const server = new CoreHttpAdapter({ client: options.client, principal,
      currentDirectory: options.currentDirectory, tools: options.toolNames }).server();
    await server.connect(transport);
    const instance = { server, transport };
    return instance;
    })();
    instances.set(key, pending);
    pending.catch(() => instances.delete(key));
    return pending;
  };

  const eventsEnabled = options.eventsEnabled === true;
  const broker = eventBrokerClient(options.client);
  const modernInstances = new Map<string, Promise<Awaited<ReturnType<typeof createModernScoutHandler>>>>();
  const modernRequests = new Map<string, { abort: AbortController; principal: string }>();
  const deliveryWorker = eventsEnabled ? startMcpEventDeliveryWorker({ relayUrl: options.relayUrl, token: options.token, broker, log }) : undefined;
  const deliverModern = async (envelope: McpBridgeBoundEnvelope, agent: string) => {
    if (!eventsEnabled || !envelope.principal || envelope.principal.agentId !== agent) {
      sendRaw({ v: 1, kind: "mcp_error", id: envelope.id, status: eventsEnabled ? 403 : 503, message: "MCP Events unavailable for this connection" });
      return;
    }
    const principal = envelope.principal;
    const key = principalKey(principal);
    let instance = modernInstances.get(key);
    if (!instance) {
      if (modernInstances.size >= MAX_IDENTITY_INSTANCES) {
        sendRaw({ v: 1, kind: "mcp_error", id: envelope.id, status: 503, message: "bridge identity capacity reached" });
        return;
      }
      instance = createModernScoutHandler(principal, new CoreHttpAdapter({ client: options.client, principal,
        currentDirectory: options.currentDirectory, tools: options.toolNames }).server(), broker);
      modernInstances.set(key, instance);
      instance.catch(() => modernInstances.delete(key));
    }
    if (modernRequests.has(envelope.id)) {
      sendRaw({ v: 1, kind: "mcp_error", id: envelope.id, status: 409, message: "request ID already active" }); return;
    }
    const abort = new AbortController();
    modernRequests.set(envelope.id, { abort, principal: key });
    try {
      const handler = await instance;
      const response = await handler.fetch(new Request("https://scout-bridge.invalid/mcp", {
        method: "POST", headers: { ...envelope.headers, "content-type": "application/json" },
        body: envelope.payload ?? "", signal: abort.signal,
      }));
      if (!abort.signal.aborted) sendRaw({ v: 1, kind: response.status === 202 ? "mcp_accepted" : "mcp_response", id: envelope.id,
        payload: await response.text(), status: response.status });
    } finally { modernRequests.delete(envelope.id); }
  };

  const catalog = mcpCatalogStamp(tools.length);
  const catalogDigest = options.catalogDigest?.trim() || catalog.digest;
  const cliVersion = options.cliVersion?.trim() || undefined;
  const toolCount = catalog.toolCount;
  const wsUrl = resolveBridgeWebSocketUrl(options.relayUrl, {
    cliVersion,
    catalogDigest,
    toolCount,
  });

  const scheduleReconnect = () => {
    const delay = Math.min(RECONNECT_MAX_DELAY_MS, 1_000 * 2 ** attempt)
      + Math.floor(Math.random() * 500);
    attempt += 1;
    reconnectTimer = setTimeout(connect, delay);
    return delay;
  };

  const healthUrl = `${new URL(options.relayUrl).origin}/healthz`;
  const fetchWithCredential = (url: string) => fetch(url, {
    headers: { authorization: `Bearer ${options.token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  const fetchHealth = () => fetchWithCredential(healthUrl);
  // The upgrade route answers a plain GET with the same 401 body it gave the handshake.
  const fetchUpgrade = () => fetchWithCredential(wsUrl.replace(/^ws/u, "http"));
  const stopForGood = (terminal: TerminalBridgeClose) => {
    if (closed) return;
    closed = true;
    mailboxAbort.abort();
    if (mailboxReconnect) clearTimeout(mailboxReconnect);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    void deliveryWorker?.close();
    transition("terminal", terminal.message);
    options.onTerminalClose?.(terminal);
  };

  const connect = () => {
    if (closed) return;
    const inventoryReads = new BridgeInventoryWindow();
    const ws = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${options.token}` },
    } as unknown as string[]);
    socket = ws;
    let lastFrameAt = Date.now();
    let openedAt = Date.now();
    let abandoned = false;
    let pingCount = 0;
    let lastErrorMessage = "";

    const forceReconnect = (reason: string) => {
      if (closed || abandoned) return;
      abandoned = true;
      clearInterval(heartbeat); heartbeatTimers.delete(heartbeat);
      if (socket === ws) socket = null;
      try {
        ws.close(4002, "bridge reconnect");
      } catch {
        // Half-open sockets may refuse a close handshake; reconnect regardless.
      }
      const delay = scheduleReconnect();
      transition("retry", `bridge: ${reason}; reconnecting in ${Math.round(delay / 1000)}s`);
    };

    const heartbeat = setInterval(() => {
      if (closed || abandoned || socket !== ws) {
        clearInterval(heartbeat); heartbeatTimers.delete(heartbeat);
        return;
      }
      if (Date.now() - lastFrameAt > BRIDGE_STALE_MS) {
        forceReconnect(`relay silent for ${Math.round(BRIDGE_STALE_MS / 1000)}s`);
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      // Byte-for-byte constant so the relay's WebSocket auto-response can
      // answer without waking the hibernated Durable Object (mcp-relay.ts
      // mirrors this literal).
      ws.send("{\"v\":1,\"kind\":\"bridge_ping\",\"id\":\"hb\"}");
      pingCount += 1;
      // Pongs only prove SOME relay instance holds this socket — during a
      // Worker deploy the old Durable Object can linger and keep answering
      // while new requests route to a fresh instance with no bridge. Ask the
      // routable instance over HTTPS whether it actually sees a bridge.
      if (pingCount % 3 === 0 && Date.now() - openedAt > 45_000) {
        void fetchHealth().then(async (res) => {
          if (closed || abandoned || socket !== ws) return;
          const failure = await readNamedBridgeAuthFailure(res);
          if (failure) {
            // The relay no longer accepts this credential; its body says which way.
            abandoned = true;
            clearInterval(heartbeat); heartbeatTimers.delete(heartbeat);
            socket = null;
            try { ws.close(1000, "credential refused"); } catch { /* already closed */ }
            stopForGood(terminalBridgeCloseFromAuthFailure(failure));
            return;
          }
          if (!res.ok) return;
          const health = await res.json() as { bridgeConnected?: boolean };
          if (health.bridgeConnected === false) {
            forceReconnect("relay no longer routes to this bridge socket");
          }
        }).catch(() => {
          // Transient healthz failures are not evidence of a dead socket.
        });
      }
    }, BRIDGE_PING_INTERVAL_MS);

    heartbeatTimers.add(heartbeat);
    ws.addEventListener("open", () => {
      attempt = 0;
      lastFrameAt = Date.now();
      openedAt = Date.now();
      sendRaw({
        v: 1,
        kind: "bridge_hello",
        id: "hello",
        ...(cliVersion ? { cliVersion } : {}),
        catalogDigest,
        toolCount,
      });
      transition("connected", `bridge: connected to relay (tools: ${options.toolNames.join(", ")}; digest: ${catalogDigest}; authenticated relay principals only)`);
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws || closed || abandoned) return;
      lastFrameAt = Date.now();
      if (typeof event.data === "string" && event.data.length < 1024) {
        try {
          const ack = JSON.parse(event.data);
          if (ack?.v === 1 && ack.kind === "bridge_ack" && Number.isSafeInteger(ack.bridgeEpoch)
            && Number.isSafeInteger(ack.connectedSince) && typeof ack.node === "string") {
            options.onGeneration?.({ node: ack.node, version: cliVersion ?? "unknown", digest: catalogDigest,
              connectedSince: ack.connectedSince, bridgeEpoch: ack.bridgeEpoch });
            return;
          }
        } catch { /* malformed frames are ignored below */ }
      }
      const envelope = parseBridgeBoundEnvelope(
        typeof event.data === "string" ? event.data : "",
      );
      if (!envelope) return;
      const agent = envelope.agent?.trim() || envelope.principal?.agentId;
      if (!agent || !envelope.principal || envelope.principal.agentId !== agent) {
        sendRaw({ v: 1, kind: "mcp_error", id: envelope.id, status: 403, message: "authenticated principal required" }); return;
      }
      if (envelope.kind === "bridge_inventory") {
        const principal = envelope.principal;
        if (modernRequests.has(envelope.id)) return;
        const admission = inventoryReads.reserve(envelope.id);
        if (admission === "duplicate") return;
        if (admission === "busy") {
          sendRaw({ v: 1, kind: "mcp_error", id: envelope.id, status: 429, message: "inventory busy" });
          return;
        }
        const read = async () => {
          if (!isLoopbackProofOrigin(new URL(options.client.origin))) return null;
          const raw = await options.client.request(BRIDGE_INVENTORY_PATH, { principal }, AbortSignal.timeout(500));
          return readHostInventorySummary(raw);
        };
        void read().catch(() => null).finally(() => inventoryReads.release(envelope.id)).then(inventory => {
          if (socket !== ws || closed || abandoned) return;
          sendRaw({ v: 1, kind: "mcp_response", id: envelope.id,
            payload: JSON.stringify({ bridgeKind: "mesh-extension", bridgeVersion: manifest.version, catalog: { digest: catalogDigest, toolCount }, inventory }) });
        });
        return;
      }
      if (envelope.kind === "mcp_cancel" && modernRequests.has(envelope.id)) {
        const pending = modernRequests.get(envelope.id)!;
        if (pending.principal === principalKey(envelope.principal)) pending.abort.abort(); return;
      }
      const protocol = envelope.headers?.["mcp-protocol-version"];
      if (envelope.kind === "mcp_request" && shouldUseModernMcpRoute(protocol, eventsEnabled)) {
        void deliverModern(envelope, agent).catch(() => sendRaw({ v: 1, kind: "mcp_error", id: envelope.id, status: 503, message: "MCP event gateway unavailable" }));
        return;
      }
      void getOrCreateInstance(envelope.principal).then((instance) => {
        if (!instance) {
          if (envelope.kind === "mcp_request") {
            sendRaw({
              v: 1,
              kind: "mcp_error",
              id: envelope.id,
              status: 503,
              message: "bridge identity capacity reached",
            });
          }
          return;
        }
        instance.transport.deliver(envelope);
      }).catch((error) => {
        if (envelope.kind === "mcp_request") {
          sendRaw({
            v: 1,
            kind: "mcp_error",
            id: envelope.id,
            status: 500,
            message: "instance failure",
          });
        }
      });
    });
    ws.addEventListener("close", (event) => {
      clearInterval(heartbeat); heartbeatTimers.delete(heartbeat);
      if (abandoned || socket !== ws) return;
      socket = null;
      if (closed) return;
      const terminal = classifyTerminalBridgeClose(event.code, event.reason ?? "", lastErrorMessage);
      if (terminal) {
        // Stop reconnecting now; the 401 body, when there is one, only refines the message.
        abandoned = true;
        void refineHandshakeAuthClose(terminal, fetchUpgrade, fetchHealth).then(stopForGood);
        return;
      }
      const delay = scheduleReconnect();
      transition("retry", `bridge: relay connection closed (${event.code}); reconnecting in ${Math.round(delay / 1000)}s`);
    });
    ws.addEventListener("error", (event) => {
      const msg = (event as { message?: unknown; error?: { message?: unknown } })?.message
        ?? (event as { error?: { message?: unknown } })?.error?.message;
      if (typeof msg === "string" && msg.trim()) lastErrorMessage = msg;
      // The paired close event drives reconnection.
    });
  };

  connect();

  const mailboxAbort = new AbortController();
  let mailboxReconnect: ReturnType<typeof setTimeout> | null = null;
  let mailboxAttempt = 0;
  let lastMailboxErrorCategory: string | null = null;
  const classifyMailboxError = (error: unknown): string => {
    const msg = error instanceof Error ? error.message.toLowerCase() : "";
    if (msg.includes("refused")) return "event_stream_refused";
    if (msg.includes("timeout") || msg.includes("timed out")) return "timeout";
    if (msg.includes("abort")) return "aborted";
    return "unavailable";
  };
  const watchMailbox = () => {
    if (closed) return;
    void watchMailboxNotifications({
      brokerUrl: options.client.origin,
      fetch: (_url, init) => options.client.eventStream(init.signal as AbortSignal),
      signal: mailboxAbort.signal,
      // Route every hint to the relay, which delivers only to that owner's open stream.
      // Gating on this process's instances would drop hints after a bridge restart,
      // while the owner's GET stream is still connected but has not POSTed again.
      onNotification: ({ agent, payload }) => {
        mailboxAttempt = 0;
        if (lastMailboxErrorCategory !== null) {
          lastMailboxErrorCategory = null;
          log("bridge: mailbox event stream recovered");
        }
        sendRaw({ v: 1, kind: "mcp_notify", id: crypto.randomUUID(), agent, payload });
      },
    }).catch((error) => {
      if (closed) return;
      const category = classifyMailboxError(error);
      if (category !== lastMailboxErrorCategory) {
        lastMailboxErrorCategory = category;
        log(`bridge: mailbox event stream ${category} (polling remains available)`);
      }
    }).finally(() => {
      if (!closed) {
        const delay = Math.min(RECONNECT_MAX_DELAY_MS, 1_000 * 2 ** Math.min(mailboxAttempt++, 5));
        mailboxReconnect = setTimeout(watchMailbox, delay);
      }
    });
  };
  watchMailbox();

  return {
    close: async () => {
      closed = true;
      for (const timer of heartbeatTimers) clearInterval(timer);
      heartbeatTimers.clear();
      mailboxAbort.abort();
      if (mailboxReconnect) clearTimeout(mailboxReconnect);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close(1000, "bridge shutting down");
      socket = null;
      for (const [, instance] of instances) {
        await instance.then(i => i.server.close()).catch(() => {});
      }
      instances.clear();
      for (const pending of modernRequests.values()) pending.abort.abort();
      await deliveryWorker?.close();
      for (const instance of modernInstances.values()) await instance.then((handler) => handler.close()).catch(() => {});
      modernInstances.clear();
    },
  };
}

/** Keep newer clients on the legacy transport until MCP Events is enabled. */
export function shouldUseModernMcpRoute(protocol: string | undefined, eventsEnabled: boolean): boolean {
  return eventsEnabled && Boolean(protocol && !/^202[45]-/.test(protocol));
}

function principalKey(p: McpEventPrincipal): string {
  return p.kind === "workload_grant"
    ? JSON.stringify([p.kind, p.id, p.issuer, p.subject, p.userId, p.ownerKey, p.node, p.agentId])
    : JSON.stringify([p.kind, p.id, p.userId, p.ownerKey, p.node, p.agentId]);
}

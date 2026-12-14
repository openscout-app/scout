import type { RuntimeEnv, RuntimeSignal } from "./portable-types.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import type { ScoutCapabilityScope } from "@openscout/protocol";

import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import type { RuntimeCapabilityMatrixInput, RuntimeMcpServerDiscoveryInput } from "./capability-matrix.js";
import {
  clientCapabilities, isObject, limit, modernMeta, readAdvertisement, readInventory, reason, text,
} from "./mcp-discovery-inventory.js";

export type RuntimeMcpServerConfig = {
  id: string;
  name?: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  disabled?: boolean;
};

export type McpDiscoveryJsonRpcTransport = {
  request<TResult = unknown>(method: string, params?: unknown): Promise<TResult>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
};

export type DiscoverMcpServersOptions = {
  servers: RuntimeMcpServerConfig[];
  scope?: ScoutCapabilityScope;
  now?: () => number;
  requestedProtocolVersion?: string;
  clientInfo?: {
    name: string;
    title?: string;
    version: string;
  };
  maxToolListPages?: number;
  maxPagesPerMethod?: number;
  maxItemsPerMethod?: number;
  maxItemsPerServer?: number;
  maxMessageBytes?: number;
  maxSchemaBytes?: number;
  createTransport?: (server: RuntimeMcpServerConfig) => McpDiscoveryJsonRpcTransport;
};

export type DiscoverMcpServersResult = {
  inputs: RuntimeCapabilityMatrixInput[];
  warnings: string[];
};

export class McpDiscoveryRpcError extends Error {
  constructor(readonly code: number | undefined, message: string, readonly data?: unknown) {
    super(reason(message));
    this.name = "McpDiscoveryRpcError";
  }
}

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
};

type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
};

export async function discoverConfiguredMcpServers(
  options: DiscoverMcpServersOptions,
): Promise<DiscoverMcpServersResult> {
  const now = options.now ?? Date.now;
  const inputs: RuntimeCapabilityMatrixInput[] = [];
  const warnings: string[] = [];

  for (const server of options.servers) {
    if (server.disabled) {
      inputs.push(buildMcpProbeInput(server, now(), "disabled", "MCP server is disabled."));
      continue;
    }

    let transport: McpDiscoveryJsonRpcTransport | null = null;
    try {
      transport = options.createTransport?.(server) ??
        createStdioMcpDiscoveryTransport(server, { maxMessageBytes: options.maxMessageBytes });
      inputs.push(await discoverOneMcpServer(server, transport, options, now(), warnings));
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      const detail = reason(error);
      warnings.push(redactSecrets(`MCP server ${server.id} discovery failed: ${detail}`));
      inputs.push(buildMcpProbeInput(server, now(), "failed", detail));
    } finally {
      await transport?.close().catch(() => undefined);
    }
  }

  return { inputs, warnings };
}

export function createStdioMcpDiscoveryTransport(
  server: RuntimeMcpServerConfig,
  options: { requestTimeoutMs?: number; maxMessageBytes?: number; env?: RuntimeEnv } = {},
): McpDiscoveryJsonRpcTransport {
  const child = spawn(server.command, server.args ?? [], {
    cwd: server.cwd,
    env: {
      ...(options.env ?? process.env),
      ...server.env,
    },
    stdio: "pipe",
  });
  return new StdioJsonRpcTransport(child, options.requestTimeoutMs ?? 10_000, limit(options.maxMessageBytes, 1_048_576));
}

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";

function supportsLegacyFallback(error: unknown): boolean {
  if (error instanceof McpDiscoveryRpcError) {
    return error.code === -32601 || error.code === -32022 || error.code === -32600;
  }
  // In-memory transports may not expose a JSON-RPC code. Never negotiate
  // again after a failed connection, timeout or cancellation.
  return error instanceof Error && error.name !== "AbortError" &&
    !/transport.*closed|timed out|timeout|server exited|invalid MCP|frame/i.test(error.message) &&
    /\b(method not found|unknown method|unexpected method|no method|unsupported protocol)\b/i.test(error.message);
}

async function negotiate(transport: McpDiscoveryJsonRpcTransport, options: DiscoverMcpServersOptions) {
  const requested = options.requestedProtocolVersion;
  if (!requested || /^2026-/.test(requested)) {
    const version = requested ?? MODERN_VERSION;
    try {
      const result = await transport.request("server/discover", { _meta: modernMeta(version) });
      if (!isObject(result)) throw new Error("Invalid MCP server/discover result.");
      const first = Array.isArray(result.supportedVersions) ? result.supportedVersions[0] : undefined;
      return {
        handshakeMethod: "server/discover" as const,
        protocolVersion: text(first, 64) || version,
        result,
      };
    } catch (error) {
      if (requested || !supportsLegacyFallback(error)) throw error;
    }
  }

  const result = await transport.request("initialize", {
    protocolVersion: requested ?? LEGACY_VERSION,
    capabilities: clientCapabilities,
    clientInfo: options.clientInfo ?? { name: "openscout-runtime", title: "OpenScout Runtime", version: "0.0.0" },
  });
  if (!isObject(result)) throw new Error("Invalid MCP initialize result.");
  await transport.notify("notifications/initialized");
  return {
    handshakeMethod: "initialize" as const,
    protocolVersion: text(result.protocolVersion, 64) || requested || LEGACY_VERSION,
    result,
  };
}

async function discoverOneMcpServer(
  server: RuntimeMcpServerConfig, transport: McpDiscoveryJsonRpcTransport,
  options: DiscoverMcpServersOptions, capturedAt: number, warnings: string[],
): Promise<RuntimeMcpServerDiscoveryInput> {
  const { result, handshakeMethod, protocolVersion } = await negotiate(transport, options);
  const info = isObject(result.serverInfo)
    ? result.serverInfo
    : isObject(result._meta) ? result._meta["io.modelcontextprotocol/serverInfo"] : undefined;
  const serverInfo = isObject(info) ? {
    name: text(info.name, 256), title: text(info.title, 256), version: text(info.version, 256),
  } : undefined;
  const input: RuntimeMcpServerDiscoveryInput = {
    kind: "mcp_server",
    serverId: server.id,
    serverName: server.name ?? serverInfo?.title ?? serverInfo?.name,
    serverInfo, protocolVersion, capturedAt, scope: options.scope, enabled: true,
    ...readAdvertisement(result.capabilities),
    supportedMethods: [], methodOutcomes: {},
    tools: { tools: [] }, resources: [], prompts: [], verifiedEvents: [],
    reconnect: {
      transportMode: "ephemeral_stdio_probe", handshakeMethod,
      resumableSession: false, catalogRefreshStrategy: "explicit_rediscovery",
    },
    readiness: {
      state: "ready", detail: `MCP server responded to ${handshakeMethod}.`, checkedAt: capturedAt,
      evidence: [{
        kind: "runtime_probe", ref: `mcp:${server.id}:${handshakeMethod}`, sourceId: server.id,
        observedAt: capturedAt, protocol: "mcp", protocolVersion, trust: "observed",
      }],
    },
  };
  await readInventory(input, transport, options, warnings);
  return input;
}

function buildMcpProbeInput(
  server: RuntimeMcpServerConfig,
  capturedAt: number,
  state: "disabled" | "failed",
  reason: string,
): RuntimeCapabilityMatrixInput {
  return {
    kind: "runtime_probe",
    id: `mcp:${server.id}`,
    name: server.name,
    capturedAt,
    raw: {
      target: "mcp_server",
      serverId: server.id,
      state,
      reason,
    },
  };
}

class StdioJsonRpcTransport implements McpDiscoveryJsonRpcTransport {
  private nextId = 1;
  private buffer = "";
  private bufferedBytes = 0;
  private stderr = "";
  private pending = new Map<number, PendingRequest>();
  private closed = false;
  private fatalError: Error | null = null;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly requestTimeoutMs: number,
    private readonly maxMessageBytes: number,
  ) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
      if (this.stderr.length > 4_000) {
        this.stderr = this.stderr.slice(-4_000);
      }
    });
    child.stdin.on("error", (error) => this.rejectAll(new Error(reason(error))));
    child.once("error", (error) => {
      this.closed = true;
      this.fatalError = new Error(reason(error));
      this.rejectAll(this.fatalError);
    });
    child.once("exit", (code, signal) => {
      this.closed = true;
      if (this.pending.size > 0) {
        this.rejectAll(new Error(reason(`MCP server exited before replying (${formatExit(code, signal)}).${this.formatStderr()}`)));
      }
    });
  }

  async request<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    if (this.closed) {
      throw this.fatalError ?? new Error("MCP transport is closed.");
    }

    const id = this.nextId;
    this.nextId += 1;
    const message: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };

    return new Promise<TResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(reason(`MCP request timed out: ${method}.${this.formatStderr()}`)));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as TResult),
        reject,
        timeout,
      });
      this.write(message).catch((error) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.closed) {
      throw this.fatalError ?? new Error("MCP transport is closed.");
    }
    const message: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    };
    await this.write(message);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new DOMException("MCP transport closed.", "AbortError"));
    if (!this.child.killed) {
      this.child.kill();
    }
  }

  private handleStdout(chunk: string): void {
    // Bound a single frame, not a stream chunk (which can span many lines).
    let offset = 0;
    while (!this.closed && offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const part = chunk.slice(offset, newline < 0 ? chunk.length : newline);
      this.bufferedBytes += Buffer.byteLength(part);
      if (this.bufferedBytes > this.maxMessageBytes) {
        this.rejectAll(new Error(`MCP response exceeds ${this.maxMessageBytes} bytes.`));
        void this.close();
        return;
      }
      this.buffer += part;
      if (newline < 0) return;
      const line = this.buffer;
      this.buffer = "";
      this.bufferedBytes = 0;
      offset = newline + 1;
      if (line.trim()) this.handleMessage(line);
    }
  }

  private handleMessage(line: string): void {
    let response: unknown;
    try {
      response = JSON.parse(line);
    } catch {
      // Treat malformed frames as transport failures, not negotiation errors.
    }
    if (!isObject(response) || response.jsonrpc !== "2.0") {
      this.rejectAll(new Error("Invalid MCP JSON-RPC response."));
      void this.close();
      return;
    }
    if ("method" in response || typeof response.id !== "number") {
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(pending.timeout);
    if (response.error) {
      const { code, message, data } = isObject(response.error) ? response.error : {};
      pending.reject(new McpDiscoveryRpcError(
        typeof code === "number" ? code : undefined,
        typeof message === "string" ? message : "MCP request failed.", data,
      ));
      return;
    }
    pending.resolve(response.result);
  }

  private async write(message: JsonRpcRequest | JsonRpcNotification): Promise<void> {
    const line = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(line, "utf8", (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private formatStderr(): string {
    const text = this.stderr.trim();
    return text ? ` stderr: ${redactSecrets(text)}` : "";
  }
}

function formatExit(code: number | null, signal: RuntimeSignal | null): string {
  if (code !== null) {
    return `code ${code}`;
  }
  if (signal) {
    return `signal ${signal}`;
  }
  return "unknown exit";
}

/**
 * Thin reconnecting stdio <-> Streamable HTTP bridge for `scout mcp`.
 *
 * IDEs that only speak stdio (Antigravity, Cursor, Zed, Claude Desktop) spawn
 * one `scout mcp` child and keep it alive for days. When the supervised shared
 * Scout MCP daemon (`scout mcp serve` on loopback) is running with the same
 * tool profile, this bridge forwards newline-delimited JSON-RPC frames over
 * loopback HTTP instead of loading an isolated server in-process.
 *
 * When the shared daemon restarts to a new version, the next request receives
 * 404 (or a brief connection refusal), the bridge transparently re-initializes
 * a fresh session with the restarted daemon, emits `notifications/tools/list_changed`
 * and `notifications/resources/list_changed` to the IDE, and replays safe or
 * unexecuted (404) requests without dropping the IDE's stdio connection.
 */
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  probeSharedMcpHealth,
  readSharedMcpOptIn,
  resolveSharedMcpSupportDirectories,
  sharedMcpPort,
  sharedMcpUrl,
  type SharedMcpHealthProbe,
} from "@openscout/runtime/extensions";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { LOCAL_MCP_TOOL_GROUPS, resolveLocalMcpProfile, type LocalMcpProfile } from "../local-tool-profile.ts";
import { runtimeMismatch } from "./runtime-match.ts";

export const SHARED_MCP_PROFILE_HEADER = "x-scout-mcp-profile";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const SAFE_REPLAY_METHODS = new Set([
  "ping",
  "tools/list",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "logging/setLevel",
]);

export type SharedMcpBridgeTarget = {
  url: string;
  healthUrl: string;
  port: number;
  profile: string;
  version: string | null;
};

export type ResolveSharedMcpBridgeOptions = {
  profile: LocalMcpProfile;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  explicitContextRoot?: string | null;
  directStdio?: boolean;
  forceBridge?: boolean;
  probeTimeoutMs?: number;
  probeHealth?: (port: number, timeoutMs?: number) => Promise<SharedMcpHealthProbe>;
  readOptIn?: (supportDirectory: string) => ReturnType<typeof readSharedMcpOptIn>;
  resolveSupportDirectory?: (env: NodeJS.ProcessEnv) => string;
};

function parseLoopbackSharedPort(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.pathname !== "/mcp") return null;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export function profileRequiresStdioOnlyTools(profile: LocalMcpProfile): boolean {
  return LOCAL_MCP_TOOL_GROUPS.board.some((tool) => profile.includes(tool));
}

export function healthMatchesRequestedProfile(
  health: { profile?: string | null; multiProfile?: boolean | null },
  requested: LocalMcpProfile,
): boolean {
  if (health.multiProfile === true) return true;
  const raw = typeof health.profile === "string" ? health.profile.trim() : "";
  if (!raw) return requested.name === "default";
  try {
    return resolveLocalMcpProfile(raw).name === requested.name;
  } catch {
    return raw === requested.name;
  }
}

/**
 * The shared daemon refuses a session that names another runtime. Notice that
 * here, while direct stdio is still possible, instead of failing `initialize`.
 */
function namesAnotherRuntime(env: NodeJS.ProcessEnv): boolean {
  const { OPENSCOUT_BROKER_URL: explicit, ...local } = env;
  if (!explicit?.trim()) return false;
  return runtimeMismatch(local, { OPENSCOUT_BROKER_URL: explicit }, resolveScoutBrokerUrl(local)) !== null;
}

/**
 * Decide whether `scout mcp` should bridge to the shared local HTTP daemon.
 * Returns null whenever direct in-process stdio should be used instead.
 */
export async function resolveSharedMcpBridgeTarget(
  options: ResolveSharedMcpBridgeOptions,
): Promise<SharedMcpBridgeTarget | null> {
  const env = options.env ?? process.env;
  const bridgeSetting = env.OPENSCOUT_MCP_BRIDGE?.trim().toLowerCase();
  if (
    options.directStdio
    || env.OPENSCOUT_MCP_DIRECT_STDIO === "1"
    || bridgeSetting === "off"
    || bridgeSetting === "0"
    || bridgeSetting === "false"
  ) {
    return null;
  }
  if (profileRequiresStdioOnlyTools(options.profile) || namesAnotherRuntime(env)) {
    return null;
  }
  if (options.explicitContextRoot) {
    const current = resolve(options.cwd ?? process.cwd());
    if (resolve(options.explicitContextRoot) !== current) {
      return null;
    }
  }

  let port: number | null = null;
  const envUrl = env.OPENSCOUT_MCP_SHARED_URL?.trim();
  if (envUrl) {
    port = parseLoopbackSharedPort(envUrl);
  }
  if (port === null) {
    const supportDirectory = options.resolveSupportDirectory
      ? options.resolveSupportDirectory(env)
      : resolveSharedMcpSupportDirectories({ env }).effectiveSupportDirectory;
    const optIn = (options.readOptIn ?? readSharedMcpOptIn)(supportDirectory);
    if (optIn?.state === "on") {
      port = optIn.port;
    } else if (options.forceBridge || bridgeSetting === "on" || bridgeSetting === "1" || bridgeSetting === "true") {
      port = sharedMcpPort(env);
    }
  }
  if (port === null) return null;

  const probe = options.probeHealth ?? probeSharedMcpHealth;
  const health = await probe(port, options.probeTimeoutMs ?? 500);
  if (!health.reachable || !health.ok) return null;
  if (!healthMatchesRequestedProfile(health, options.profile)) return null;

  return {
    url: sharedMcpUrl(port),
    healthUrl: `http://127.0.0.1:${port}/health`,
    port,
    profile: options.profile.name,
    version: health.version,
  };
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type StdioToSharedHttpBridgeOptions = {
  url: string;
  healthUrl?: string;
  /** Canonical MCP profile name to request from a multi-profile shared daemon and verify on reconnect. */
  profile?: string;
  input?: Readable;
  output?: Writable;
  fetchImpl?: typeof fetch;
  reconnectTimeoutMs?: number;
  reconnectBackoffMs?: readonly number[];
  /** Disable background GET SSE notifications stream (useful in minimal mocks). */
  enableNotificationStream?: boolean;
  log?: (message: string) => void;
};

export type StdioBridgeResult = {
  reconnects: number;
  lastDaemonVersion: string | null;
};

const DEFAULT_BACKOFF_MS = [100, 200, 400, 750, 1000] as const;

function parseSseDataBlocks(chunkBuffer: string, flush = false): { payloads: string[]; remainder: string } {
  const normalized = chunkBuffer.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  const remainder = flush ? "" : (blocks.pop() ?? "");
  const payloads: string[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join("\n").trim();
      if (joined) payloads.push(joined);
    }
  }
  return { payloads, remainder };
}

function extractInitializeMeta(payload: JsonRpcMessage): { protocolVersion: string | null; daemonVersion: string | null } {
  const result = payload.result && typeof payload.result === "object"
    ? payload.result as { protocolVersion?: unknown; serverInfo?: { version?: unknown } }
    : null;
  return {
    protocolVersion: typeof result?.protocolVersion === "string" ? result.protocolVersion : null,
    daemonVersion: typeof result?.serverInfo?.version === "string" ? result.serverInfo.version : null,
  };
}

function isSafeToReplayOnTransportError(message: JsonRpcMessage): boolean {
  return typeof message.method === "string" && SAFE_REPLAY_METHODS.has(message.method);
}

function isServerNotInitializedResponse(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  if (/server not initialized/i.test(bodyText)) return true;
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: unknown; message?: unknown } };
    return parsed?.error?.code === -32000
      && typeof parsed?.error?.message === "string"
      && /not initialized/i.test(parsed.error.message);
  } catch {
    return false;
  }
}

/**
 * Forward MCP stdio JSON-RPC frames to a local Streamable HTTP Scout MCP daemon
 * and transparently recover across daemon restarts.
 */
export async function runStdioToSharedHttpBridge(
  options: StdioToSharedHttpBridgeOptions,
): Promise<StdioBridgeResult> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const fetchImpl = options.fetchImpl ?? fetch;
  const healthUrl = options.healthUrl ?? options.url.replace(/\/mcp\/?$/, "/health");
  const reconnectTimeoutMs = options.reconnectTimeoutMs ?? 5_000;
  const backoff = options.reconnectBackoffMs ?? DEFAULT_BACKOFF_MS;
  const log = options.log ?? ((message: string) => console.error(`[scout-mcp-bridge] ${message}`));
  const requestedProfile = options.profile ? resolveLocalMcpProfile(options.profile) : null;

  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let lastDaemonVersion: string | null = null;
  let cachedInitialize: JsonRpcMessage | null = null;
  let clientInitialized = false;
  let reconnects = 0;
  let closed = false;
  let reconnectPromise: Promise<boolean> | null = null;
  let notificationStreamAbort: AbortController | null = null;

  const writeFrame = (frame: unknown) => {
    if (closed) return;
    output.write(`${JSON.stringify(frame)}\n`);
  };

  const writeRawJsonLine = (raw: string) => {
    if (closed) return;
    try {
      const parsed = JSON.parse(raw) as JsonRpcMessage | JsonRpcMessage[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) writeFrame(item);
      } else {
        writeFrame(parsed);
      }
    } catch {
      // Ignore malformed SSE comment or non-JSON keepalive frames.
    }
  };

  const buildHeaders = (includeSession: boolean): Record<string, string> => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (includeSession && sessionId) headers["mcp-session-id"] = sessionId;
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    if (requestedProfile) headers[SHARED_MCP_PROFILE_HEADER] = requestedProfile.name;
    return headers;
  };

  const stopNotificationStream = () => {
    notificationStreamAbort?.abort();
    notificationStreamAbort = null;
  };

  const startNotificationStream = () => {
    if (options.enableNotificationStream === false || closed || !sessionId) return;
    stopNotificationStream();
    const controller = new AbortController();
    notificationStreamAbort = controller;
    const activeSessionId = sessionId;
    void (async () => {
      try {
        const response = await fetchImpl(options.url, {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            "mcp-session-id": activeSessionId,
            ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
          },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          if (
            response.status === 404
            && !controller.signal.aborted
            && !closed
            && sessionId === activeSessionId
            && cachedInitialize
          ) {
            void reconnectSession();
          }
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!controller.signal.aborted && !closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseDataBlocks(buffer);
          buffer = parsed.remainder;
          for (const payload of parsed.payloads) writeRawJsonLine(payload);
        }
        const tail = parseSseDataBlocks(buffer, true);
        for (const payload of tail.payloads) writeRawJsonLine(payload);
      } catch {
        // Closed intentionally on shutdown or daemon restart; POST path triggers reconnect.
      }
    })();
  };

  const readJsonRpcMessages = async (response: Response): Promise<JsonRpcMessage[]> => {
    if (response.status === 202 || response.status === 204) return [];
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/event-stream") && response.body) {
      const messages: JsonRpcMessage[] = [];
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseDataBlocks(buffer);
        buffer = parsed.remainder;
        for (const payload of parsed.payloads) {
          try {
            const msg = JSON.parse(payload) as JsonRpcMessage | JsonRpcMessage[];
            if (Array.isArray(msg)) messages.push(...msg);
            else messages.push(msg);
          } catch {
            // Skip malformed chunks.
          }
        }
      }
      const tail = parseSseDataBlocks(buffer, true);
      for (const payload of tail.payloads) {
        try {
          const msg = JSON.parse(payload) as JsonRpcMessage | JsonRpcMessage[];
          if (Array.isArray(msg)) messages.push(...msg);
          else messages.push(msg);
        } catch {
          // Skip malformed chunks.
        }
      }
      return messages;
    }
    const text = (await response.text()).trim();
    if (!text) return [];
    const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
    return Array.isArray(parsed) ? parsed : [parsed];
  };

  const streamResponseToOutput = async (response: Response, onMessage?: (msg: JsonRpcMessage) => void): Promise<void> => {
    if (response.status === 202 || response.status === 204) return;
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseDataBlocks(buffer);
        buffer = parsed.remainder;
        for (const payload of parsed.payloads) {
          try {
            const msg = JSON.parse(payload) as JsonRpcMessage | JsonRpcMessage[];
            const items = Array.isArray(msg) ? msg : [msg];
            for (const item of items) {
              onMessage?.(item);
              writeFrame(item);
            }
          } catch {
            // Skip comments / non-JSON lines.
          }
        }
      }
      const tail = parseSseDataBlocks(buffer, true);
      for (const payload of tail.payloads) {
        try {
          const msg = JSON.parse(payload) as JsonRpcMessage | JsonRpcMessage[];
          const items = Array.isArray(msg) ? msg : [msg];
          for (const item of items) {
            onMessage?.(item);
            writeFrame(item);
          }
        } catch {
          // Skip comments / non-JSON lines.
        }
      }
      return;
    }
    const messages = await readJsonRpcMessages(response);
    for (const msg of messages) {
      onMessage?.(msg);
      writeFrame(msg);
    }
  };

  const waitForDaemonHealthy = async (): Promise<boolean> => {
    const deadline = Date.now() + reconnectTimeoutMs;
    let attempt = 0;
    while (!closed) {
      try {
        const res = await fetchImpl(healthUrl, { method: "GET", signal: AbortSignal.timeout(800) });
        if (res.ok) {
          const body = await res.json().catch(() => null) as {
            ok?: unknown;
            profile?: string | null;
            multiProfile?: boolean | null;
          } | null;
          if (!body || body.ok !== false) {
            if (!requestedProfile || !body || healthMatchesRequestedProfile(body, requestedProfile)) {
              return true;
            }
          }
        }
      } catch {
        // Still restarting.
      }
      if (Date.now() >= deadline) return false;
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 500;
      attempt += 1;
      await new Promise((r) => setTimeout(r, delay));
    }
    return false;
  };

  const reconnectSession = async (): Promise<boolean> => {
    if (reconnectPromise) return reconnectPromise;
    reconnectPromise = (async () => {
      if (!cachedInitialize) return false;
      stopNotificationStream();
      sessionId = null;

      const healthy = await waitForDaemonHealthy();
      if (!healthy || closed) return false;

      const reinitMessage: JsonRpcMessage = {
        jsonrpc: "2.0",
        id: "__scout_bridge_reinit__",
        method: "initialize",
        params: cachedInitialize.params ?? {},
      };
      try {
        const initResponse = await fetchImpl(options.url, {
          method: "POST",
          headers: buildHeaders(false),
          body: JSON.stringify(reinitMessage),
        });
        if (!initResponse.ok) return false;
        const newSessionId = initResponse.headers.get("mcp-session-id");
        if (!newSessionId) return false;
        const initMessages = await readJsonRpcMessages(initResponse);
        const initReply = initMessages.find((msg) => msg.result !== undefined);
        if (initReply) {
          const meta = extractInitializeMeta(initReply);
          if (meta.protocolVersion) protocolVersion = meta.protocolVersion;
          if (meta.daemonVersion) lastDaemonVersion = meta.daemonVersion;
        }
        sessionId = newSessionId;

        if (clientInitialized) {
          await fetchImpl(options.url, {
            method: "POST",
            headers: buildHeaders(true),
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          }).catch(() => {});
        }
        reconnects += 1;
        log(`reconnected to shared Scout MCP${lastDaemonVersion ? ` (${lastDaemonVersion})` : ""}`);
        startNotificationStream();
        writeFrame({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        writeFrame({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      reconnectPromise = null;
    });
    return reconnectPromise;
  };

  const forwardMessage = async (message: JsonRpcMessage): Promise<void> => {
    const isInit = message.method === "initialize";
    if (isInit) {
      cachedInitialize = message;
      const requestedProtocol = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      if (typeof requestedProtocol === "string") protocolVersion = requestedProtocol;
    } else if (message.method === "notifications/initialized") {
      clientInitialized = true;
    }

    const sendOnce = async () => fetchImpl(options.url, {
      method: "POST",
      headers: buildHeaders(!isInit),
      body: JSON.stringify(message),
    });

    try {
      // Wait for any in-flight reconnect and lazily re-establish a dropped session
      // before sending so we never emit a headerless POST that triggers HTTP 400
      // (-32000 Bad Request: Server not initialized) and wedges the bridge.
      if (!isInit && cachedInitialize) {
        if (reconnectPromise) {
          await reconnectPromise;
        }
        if (!sessionId) {
          const recovered = await reconnectSession();
          if (!recovered) {
            if (message.id !== undefined) {
              writeFrame({
                jsonrpc: "2.0",
                id: message.id,
                error: {
                  code: -32001,
                  message: "Scout MCP server is temporarily unavailable; retry once it restarts.",
                },
              });
            }
            return;
          }
          if (message.method === "notifications/initialized") {
            return;
          }
        }
      }

      let response = await sendOnce();

      if (!isInit && cachedInitialize && response.status === 404) {
        // The shared daemon restarted and forgot the previous Mcp-Session-Id
        // before running any handler. Re-initialize and replay this request once.
        const recovered = await reconnectSession();
        if (recovered) {
          response = await sendOnce();
        }
      } else if (!isInit && cachedInitialize && response.status === 400) {
        const bodyText = (await response.clone().text().catch(() => "")).trim();
        if (isServerNotInitializedResponse(response.status, bodyText)) {
          const recovered = await reconnectSession();
          if (recovered) {
            response = await sendOnce();
          }
        }
      }

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).trim();
        if (message.id !== undefined) {
          writeFrame({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32000,
              message: text || `Shared Scout MCP answered HTTP ${response.status}`,
            },
          });
        }
        return;
      }

      if (isInit) {
        const newSessionId = response.headers.get("mcp-session-id");
        if (newSessionId) sessionId = newSessionId;
      }

      await streamResponseToOutput(response, (reply) => {
        if (isInit && reply.result !== undefined) {
          const meta = extractInitializeMeta(reply);
          if (meta.protocolVersion) protocolVersion = meta.protocolVersion;
          if (meta.daemonVersion) lastDaemonVersion = meta.daemonVersion;
        }
      });

      if (isInit && sessionId) {
        startNotificationStream();
      }
    } catch (error) {
      if (!isInit && cachedInitialize) {
        const recovered = await reconnectSession();
        if (recovered && isSafeToReplayOnTransportError(message)) {
          try {
            const retried = await sendOnce();
            if (retried.ok) {
              await streamResponseToOutput(retried);
              return;
            }
          } catch {
            // Fall through to structured JSON-RPC error below.
          }
        }
        if (message.id !== undefined) {
          writeFrame({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32001,
              message: recovered
                ? "Scout MCP server restarted and reconnected; retry this request."
                : `Scout MCP server connection lost: ${error instanceof Error ? error.message : String(error)}`,
            },
          });
        }
        return;
      }
      if (message.id !== undefined) {
        writeFrame({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32000,
            message: `Shared Scout MCP request failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        });
      }
    }
  };

  const inFlight = new Set<Promise<void>>();
  let lineBuffer = "";

  const enqueueLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: JsonRpcMessage | JsonRpcMessage[];
    try {
      parsed = JSON.parse(trimmed) as JsonRpcMessage | JsonRpcMessage[];
    } catch {
      return;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      const task = forwardMessage(item).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    }
  };

  await new Promise<void>((resolveDone) => {
    const onData = (chunk: Buffer | string) => {
      lineBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newlineIndex = lineBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        enqueueLine(line);
        newlineIndex = lineBuffer.indexOf("\n");
      }
    };
    const onEnd = () => {
      if (lineBuffer.trim()) {
        enqueueLine(lineBuffer);
        lineBuffer = "";
      }
      cleanup();
      resolveDone();
    };
    const cleanup = () => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
    };
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", onEnd);
    input.resume();
  });

  await Promise.allSettled([...inFlight]);
  closed = true;
  stopNotificationStream();

  if (sessionId) {
    await fetchImpl(options.url, {
      method: "DELETE",
      headers: { "mcp-session-id": sessionId },
      signal: AbortSignal.timeout(500),
    }).catch(() => {});
  }

  return { reconnects, lastDaemonVersion };
}

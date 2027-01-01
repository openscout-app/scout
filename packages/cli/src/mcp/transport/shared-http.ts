import { required } from "../../lib/shared/errors.ts";
/**
 * One Scout MCP process for every local harness session.
 *
 * Each harness connects by URL (Streamable HTTP) instead of launching its
 * own `scout mcp` child. On a connection's first request the server finds
 * the local process on the other end of the socket, resolves the harness
 * session behind it (see peer-process.ts) and opens a protocol endpoint for
 * that connection. Every endpoint runs one shared set of tool definitions
 * (see shared-tools.ts) with the environment and directory a stdio child
 * would have had. Later requests carry `Mcp-Session-Id` and reach the same
 * endpoint, from the same process. One shared server serves one runtime.
 *
 * Codex runs many threads in one app-server process and opens one MCP
 * session per thread. Its process says nothing about the thread, so a Codex
 * connection takes its thread from the first `tools/call` that names one
 * (see codex-threads.ts) and refuses a call that names another.
 *
 * Tool handlers mostly await the runtime, so one event loop serves many
 * sessions; the stats endpoint reports event-loop delay so a stall shows up
 * as a number instead of a guess.
 */
import { createLoopbackAuthority, eventsKeyFile, LOOPBACK_PROOF_HEADER, publishLoopbackKey, sharedMcpKeyFile } from "@openscout/runtime/client";
import { resolveOpenScoutStateDirectory } from "@openscout/runtime/config";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { SCOUT_APP_VERSION } from "../../lib/shared/product.ts";
import { codexThreadIdFromMeta, codexTurnIdFromMeta, findCodexRollout, readCodexRolloutCwd } from "./codex-threads.ts";
import { findLoopbackPeerPid, isProcessAlive, resolvePeerIdentity, type PeerIdentity } from "./peer-process.ts";
import { loadAskModules } from "../default-dependencies.ts";
import { deferred, scheduleDeferredModules } from "../lazy.ts";
import { resolveLocalMcpProfile, type LocalMcpProfile } from "../local-tool-profile.ts";
import { localEventReader } from "../server-core.ts";
import { MCP_EVENTS_PROTOCOL } from "@openscout/protocol";
import { runtimeMismatch } from "./runtime-match.ts";
import { createSharedScoutTools, type ScoutSessionContext, type SharedScoutTools, type SharedToolRequest } from "./shared-tools.ts";
import { profileRequiresStdioOnlyTools, SHARED_MCP_PROFILE_HEADER } from "./stdio-http-bridge.ts";

const loadMcpEvents = deferred(() => import("./mcp-events.ts"));

/** Keys that name one session. The shared process's own values never leak into a connection. */
export const SESSION_KEYS = /^(AI_AGENT$|AGENT$|CLAUDE_|CLAUDECODE$|CODEX_|GROK_|KIMI_|OPENCODE($|_)|PI_|FLUE_|DEVIN_|HERMES_|CURSOR_AGENT$|ANTIGRAVITY_|SHELLEY_CONVERSATION_ID$|OPENSCOUT_AGENT$|OPENSCOUT_MANAGED_AGENT$|OPENSCOUT_HARNESS$|OPENSCOUT_SESSION_ID$|OPENSCOUT_CODEX_THREAD_ID$|OPENSCOUT_CREW_ROLE$|OPENSCOUT_ATTRIBUTION_KEY_FILE$|OPENSCOUT_REPLY_CONTEXT|OPENSCOUT_MCP_ENABLE_NOTIFICATIONS$|TRACEPARENT$|TRACESTATE$|TMUX|TERM_PROGRAM|GHOSTTY_|HERDR_|REX_|PWD$)/;

/**
 * Keys that choose the runtime. A shared server serves one runtime: its own
 * values win in every session, so tools that read them at call time agree
 * with the ones that read them when the shared tools were built.
 */
export const RUNTIME_KEYS = /^(OPENSCOUT_BROKER_|OPENSCOUT_WEB_|SCOUT_WEB_|OPENSCOUT_INSTANCE|OPENSCOUT_CLIENT_INSTANCE$|OPENSCOUT_EXPOSE_)/;

type CodexThread = {
  /** Claimed by the first call that names a thread, before anything awaits; never changes. */
  id: string;
  rollout: string | null;
  /** The folder of the last turn resolved, for /sessions. */
  cwd: string | null;
  /** The current turn's context. A promise, so concurrent calls in a turn share one lookup. */
  turn: { id: string | null; context: Promise<ScoutSessionContext> } | null;
};

type Connection = {
  id: string;
  transport: WebStandardStreamableHTTPServerTransport;
  server: Server;
  lifetime: AbortController;
  identity: PeerIdentity;
  /** The session as the process describes it: environment, folder, notification target. */
  context: ScoutSessionContext;
  /** A Codex connection's thread, set by its first call that names one. */
  thread: CodexThread | null;
  openedAt: number;
  lastRequestAt: number;
  requests: number;
  inFlight: number;
};

export type SharedMcpServerOptions = {
  profile?: LocalMcpProfile;
  host?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
  /** Cap on concurrent requests from one connection, so one session cannot crowd out the rest. */
  maxInFlightPerConnection?: number;
  /** How often to drop connections whose harness process has exited or that sat idle too long. */
  reapIntervalMs?: number;
  /**
   * Drop a Codex connection with nothing in flight after this long without
   * a request. Codex gets 404 on its next request and opens a new session.
   * 0 keeps idle connections.
   */
  idleTimeoutMs?: number;
  /** Send notifications/scout/reply on every connection (stdio's `--notifications`). */
  notifications?: boolean;
  log?: (message: string) => void;
  /** Resolves the session behind a peer process. Tests stand in a harness here. */
  resolveIdentity?: (pid: number) => Promise<PeerIdentity>;
};

export type SharedMcpServerHandle = {
  url: string;
  port: number;
  connections: () => Connection[];
  stats: () => ReturnType<typeof statsOf> & { profile: string };
  stop: () => Promise<void>;
};

export function createLagSampler(intervalMs = 50, keep = 1200) {
  const samples: number[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    start() {
      if (timer) return;
      let expected = performance.now() + intervalMs;
      timer = setInterval(() => {
        const now = performance.now();
        samples.push(Math.max(0, now - expected));
        if (samples.length > keep) samples.shift();
        expected = now + intervalMs;
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
    summary: () => {
      const sorted = [...samples].sort((a, b) => a - b);
      const at = (q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
      return { p50: +at(0.5).toFixed(2), p99: +at(0.99).toFixed(2), max: +(sorted.at(-1) ?? 0).toFixed(2), samples: sorted.length };
    },
  };
}

/**
 * Every process this server has served that is still alive, connected or
 * not. A Codex app-server whose idle session was dropped reconnects to the
 * same URL on its next call, so scout-base keeps a draining server up until
 * this reaches zero.
 */
function liveClients(clientPids: Set<number>): number[] {
  for (const pid of clientPids) {
    if (!isProcessAlive(pid)) clientPids.delete(pid);
  }
  return [...clientPids].sort((a, b) => a - b);
}

function statsOf(connections: Map<string, Connection>, lag: ReturnType<typeof createLagSampler>, clientPids: Set<number>, startedAt: string) {
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    version: SCOUT_APP_VERSION,
    startedAt,
    connections: connections.size,
    clientPids: liveClients(clientPids),
    rssMB: +(memory.rss / 1048576).toFixed(1),
    heapUsedMB: +(memory.heapUsed / 1048576).toFixed(1),
    eventLoopDelayMs: lag.summary(),
  };
}

/** What /sessions shows. Never the MCP session id: it authorizes requests. */
function describe(connection: Connection, now = Date.now()) {
  return {
    harness: connection.identity.harness,
    sessionId: connection.thread?.id ?? connection.identity.sessionId,
    pid: connection.identity.pid,
    harnessPid: connection.identity.harnessPid,
    cwd: connection.thread?.cwd ?? connection.identity.cwd,
    agent: connection.identity.env.OPENSCOUT_AGENT ?? null,
    idleSeconds: Math.round((now - connection.lastRequestAt) / 1000),
    requests: connection.requests,
    inFlight: connection.inFlight,
  };
}

export function sessionEnvironment(base: NodeJS.ProcessEnv, peer: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (!SESSION_KEYS.test(key)) env[key] = value;
  for (const [key, value] of Object.entries(peer)) if (!RUNTIME_KEYS.test(key)) env[key] = value;
  return env;
}

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** DNS rebinding and cross-site requests: only loopback names, and no foreign browser origin. */
function refuseForeignRequest(request: Request): Response | null {
  if (!LOOPBACK_HOST.test(request.headers.get("host") ?? "")) return new Response("host not allowed", { status: 403 });
  const origin = request.headers.get("origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch { /* not a URL */ }
    if (!LOOPBACK_HOST.test(host)) return new Response("origin not allowed", { status: 403 });
  }
  return null;
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

const EVENT_STREAM_OPENING = new TextEncoder().encode(": open\n\n");

/**
 * Bun.serve sends a streaming response's headers with its first body chunk.
 * A tool call's event stream has no chunk until the tool returns, so a client
 * that limits how long a POST may wait for headers (Claude Code allows 60
 * seconds) gives up on every call that runs longer, such as a task wait.
 * An SSE comment as the first chunk sends the headers at once. Event-stream
 * parsers skip comment lines, so the messages that follow are unchanged.
 */
export function openEventStream(response: Response): Response {
  const source = response.body;
  if (!source || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) return response;
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(EVENT_STREAM_OPENING); },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    // The client went away: tell the transport, which drops the stream's mapping.
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function isInitializeRequest(request: Request): Promise<boolean> {
  try {
    const body = await request.clone().json();
    return (Array.isArray(body) ? body : [body]).some((message) => message?.method === "initialize");
  } catch {
    return false;
  }
}

export async function startSharedScoutMcpServer(options: SharedMcpServerOptions = {}): Promise<SharedMcpServerHandle> {
  // A bundle replacement can precede the background preload. Once
  // an Ask is accepted, the client must still be able to get its reply.
  await loadAskModules();
  const baseEnv = options.env ?? process.env;
  const log = options.log ?? ((message: string) => console.error(`[scout-mcp-shared] ${message}`));
  const maxInFlight = options.maxInFlightPerConnection ?? 32;
  const idleTimeoutMs = options.idleTimeoutMs ?? 2 * 60 * 60 * 1000;
  const serverRuntimeUrl = baseEnv.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl();
  const connections = new Map<string, Connection>();
  const clientPids = new Set<number>();
  // Under scout-base, every process served is registered on disk before its
  // session is answered, so a drain outlives a crash of this server.
  const clientsDirectory = baseEnv.OPENSCOUT_MCP_SHARED_CLIENTS_DIR?.trim() || null;
  const registerClient = (pid: number) => {
    if (!clientsDirectory) return;
    try {
      mkdirSync(clientsDirectory, { recursive: true });
      writeFileSync(join(clientsDirectory, String(pid)), "");
    } catch (error) {
      log(`could not register client pid ${pid}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const startedAt = new Date().toISOString();
  const profile = options.profile ?? resolveLocalMcpProfile(baseEnv.OPENSCOUT_MCP_PROFILE);
  const lag = createLagSampler();
  // Built once per requested profile so UI ADEs (apps, tasks, operator, chat, routing)
  // and lean/default clients share one supervised HTTP daemon without profile drift.
  const MAX_CACHED_PROFILES = 16;
  const defaultTools = createSharedScoutTools(baseEnv, profile);
  const toolsByProfile = new Map<string, SharedScoutTools>([[profile.name, defaultTools]]);
  const resolveConnectionTools = (request: Request): SharedScoutTools | Response => {
    const rawHeader = request.headers.get(SHARED_MCP_PROFILE_HEADER)?.trim();
    if (!rawHeader) return defaultTools;
    let requested: LocalMcpProfile;
    try {
      requested = resolveLocalMcpProfile(rawHeader);
    } catch (error) {
      return jsonRpcError(400, -32602, error instanceof Error ? error.message : `Invalid MCP profile "${rawHeader}".`);
    }
    if (profileRequiresStdioOnlyTools(requested)) {
      return jsonRpcError(400, -32602, `MCP profile "${requested.name}" requires stdio-only tools and cannot run on shared HTTP.`);
    }
    let cached = toolsByProfile.get(requested.name);
    if (!cached) {
      if (toolsByProfile.size >= MAX_CACHED_PROFILES) {
        return jsonRpcError(429, -32000, "Too many distinct MCP profiles cached on this shared server.");
      }
      cached = createSharedScoutTools(baseEnv, requested);
      toolsByProfile.set(requested.name, cached);
    }
    return cached;
  };
  const stats = () => ({ ...statsOf(connections, lag, clientPids, startedAt), profile: profile.name });

  const close = async (connection: Connection, reason: string) => {
    if (!connections.delete(connection.id)) return;
    if (!connections.size) lag.stop();
    log(`closed ${connection.identity.harness} ${connection.thread?.id ?? connection.identity.sessionId ?? "?"}: ${reason}; ${connections.size} open`);
    connection.lifetime.abort();
    await connection.server.close().catch(() => {});
  };

  /**
   * A Codex call runs as its thread: CODEX_THREAD_ID and the folder of the
   * thread's current turn. The thread is claimed before anything awaits, so
   * two first calls that name different threads can't both bind.
   */
  const threadContext = (connection: Connection, threadId: string, turnId: string | null): Promise<ScoutSessionContext> => {
    const thread = connection.thread ??= { id: threadId, rollout: null, cwd: null, turn: null };
    if (thread.id !== threadId) {
      throw new McpError(ErrorCode.InvalidRequest, `This MCP session belongs to Codex thread ${thread.id}, not ${threadId}. Open a new MCP session for that thread.`);
    }
    if (thread.turn && (turnId === null || thread.turn.id === turnId)) return thread.turn.context;

    const codexHome = connection.identity.env.CODEX_HOME || join(connection.identity.env.HOME || homedir(), ".codex");
    const resolve = async (): Promise<ScoutSessionContext> => {
      thread.rollout ??= await findCodexRollout(threadId, codexHome);
      if (!thread.rollout) {
        throw new McpError(ErrorCode.InvalidRequest, `Scout MCP found no rollout for Codex thread ${threadId} under ${join(codexHome, "sessions")}, so it can't tell which folder this call works in. Ephemeral threads need the stdio server (scout mcp).`);
      }
      // Codex writes a turn's turn_context before it samples the model; allow
      // a moment in case the call outruns the rollout writer.
      let cwd: string | null = null;
      for (let attempt = 0; attempt < 6 && !cwd; attempt += 1) {
        if (attempt) await Bun.sleep(100 * attempt);
        cwd = await readCodexRolloutCwd(thread.rollout, turnId);
      }
      if (!cwd) {
        throw new McpError(ErrorCode.InvalidRequest, `The rollout of Codex thread ${threadId} (${thread.rollout}) has no folder for turn ${turnId ?? "?"}, so Scout MCP can't tell where this call works.`);
      }
      if (thread.cwd === null) log(`bound ${connection.identity.harness} pid ${connection.identity.pid} to thread ${threadId} (${cwd})`);
      thread.cwd = cwd;
      return {
        env: { ...connection.context.env, CODEX_THREAD_ID: threadId },
        currentDirectory: cwd,
        scope: connection.context.scope,
      };
    };
    const turn = { id: turnId, context: resolve() };
    thread.turn = turn;
    // A failed lookup is not cached: the next call looks again.
    turn.context.catch(() => { if (thread.turn === turn) thread.turn = null; });
    return turn.context;
  };

  const stateDirectory = resolveOpenScoutStateDirectory(baseEnv);
  const modernInFlight = new Map<number, number>();
  const open = async (request: Request, clientPort: number): Promise<Response> => {
    // Revision 2026-07-28 is stateless. Never let a client-supplied
    // clientInfo or session id stand in for the OS peer on these requests.
    const modern = request.headers.get("mcp-protocol-version") === MCP_EVENTS_PROTOCOL
      && baseEnv.OPENSCOUT_MCP_EVENTS !== "0" && existsSync(eventsKeyFile(stateDirectory));
    if (!modern && !(await isInitializeRequest(request))) return jsonRpcError(400, -32000, "Bad Request: Server not initialized");
    const peerPid = await findLoopbackPeerPid(clientPort);
    if (!peerPid) return new Response("could not find the local process for this connection", { status: 403 });
    const identity = await (options.resolveIdentity ?? resolvePeerIdentity)(peerPid);
    const mismatch = runtimeMismatch(baseEnv, identity.env, serverRuntimeUrl);
    if (mismatch) {
      log(`refused pid ${identity.pid}: ${mismatch}`);
      return new Response(`Scout MCP: ${mismatch}. Use that runtime's own MCP server.`, { status: 409 });
    }
    const connectionTools = resolveConnectionTools(request);
    if (connectionTools instanceof Response) return connectionTools;
    const env = sessionEnvironment(baseEnv, identity.env);
    if (modern) env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS = "0";
    else if (options.notifications) env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS = "1";
    const lifetime = new AbortController();
    let server: Server | undefined;
    let connection: Connection | undefined;
    const context: ScoutSessionContext = {
      env,
      currentDirectory: identity.cwd ?? env.HOME ?? "/",
      scope: {
        lifetime: lifetime.signal,
        flights: new Set(),
        notify: (params) => required(server, "connected MCP server").notification({ method: "notifications/scout/reply", params }),
      },
    };
    if (modern) {
      if (identity.harness !== "claude" || !identity.sessionId || env.CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS !== "1") {
        return jsonRpcError(400, -32000, "Use initialize for this client");
      }
      const active = modernInFlight.get(peerPid) ?? 0;
      if (active >= maxInFlight) return new Response("too many requests in flight for this process", { status: 429 });
      modernInFlight.set(peerPid, active + 1);
      clientPids.add(peerPid);
      registerClient(peerPid);
      try {
        const { createModernScoutHandler, eventBrokerClient } = await loadMcpEvents();
        const reader = await localEventReader(env, context.currentDirectory, identity.sessionId);
        server = connectionTools.connect(context);
        const handler = await createModernScoutHandler(reader, server, eventBrokerClient(serverRuntimeUrl, stateDirectory));
        try { return await handler.fetch(request); }
        finally { await handler.close(); }
      } catch {
        return jsonRpcError(503, -32603, "Local MCP Events unavailable; use initialize for legacy tools");
      } finally {
        lifetime.abort();
        const remaining = (modernInFlight.get(peerPid) ?? 1) - 1;
        if (remaining) modernInFlight.set(peerPid, remaining);
        else modernInFlight.delete(peerPid);
      }
    }
    server = connectionTools.connect(async (call: SharedToolRequest) => {
      // Catalog traffic (tools/list, prompts) is the same for every thread.
      if (!connection || identity.harness !== "codex" || call.method !== "tools/call") return context;
      const threadId = codexThreadIdFromMeta(call.params?._meta);
      if (!threadId) {
        // Guessing would credit the call to whichever thread came first.
        throw new McpError(ErrorCode.InvalidRequest, "Codex sent this tool call without _meta.threadId, so Scout MCP can't tell which thread made it. The shared server needs a Codex that names the thread on each call (codex-cli 0.169 does); otherwise use the stdio server (scout mcp).");
      }
      return threadContext(connection, threadId, codexTurnIdFromMeta(call.params?._meta));
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        const now = Date.now();
        connection = {
          id, transport, server: server, lifetime, identity, context, thread: null,
          openedAt: now, lastRequestAt: now, requests: 1, inFlight: 0,
        };
        connections.set(id, connection);
        lag.start();
        clientPids.add(identity.pid);
        registerClient(identity.pid);
        log(`opened ${identity.harness} ${identity.sessionId ?? "?"} (pid ${identity.harnessPid}, ${identity.cwd ?? "?"}); ${connections.size} open`);
      },
      onsessionclosed: (id) => {
        const existing = connections.get(id);
        if (existing) void close(existing, "client ended the session");
      },
    });
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    if (!connection) {
      lifetime.abort();
      await server.close().catch(() => {});
    }
    return openEventStream(response);
  };

  /**
   * A session id authorizes requests only from the process that opened it.
   * Checked on every request: a port says nothing once its socket closes,
   * and Bun.serve doesn't tell us when that happens.
   */
  const fromSameProcess = async (connection: Connection, clientPort: number): Promise<boolean> => {
    // No process at all usually means the client already closed the socket;
    // look once more before refusing in case lsof caught it mid-change.
    const peer = (await findLoopbackPeerPid(clientPort)) ?? (await Bun.sleep(25), await findLoopbackPeerPid(clientPort));
    if (peer !== connection.identity.pid) {
      log(`client port ${clientPort} belongs to pid ${peer ?? "none"}, not ${connection.identity.pid}`);
      return false;
    }
    return true;
  };

  const diagnostics = createLoopbackAuthority("shared-mcp");
  const httpServer = Bun.serve({
    hostname: options.host ?? "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 0,
    async fetch(request, srv) {
      const refused = refuseForeignRequest(request);
      if (refused) return refused;
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        const address = srv.requestIP(request)?.address;
        if (!address || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address) || request.method !== "GET") {
          return new Response("method or address not allowed", { status: 403 });
        }
        return Response.json({
          ok: true,
          schema: "scout.mcp.health/v1",
          version: SCOUT_APP_VERSION,
          pid: process.pid,
          startedAt,
          profile: profile.name,
          multiProfile: true,
          connections: connections.size,
        });
      }
      if (url.pathname === "/stats" || url.pathname === "/sessions") {
        const address = srv.requestIP(request)?.address;
        if (!address || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address) || request.method !== "GET"
          || !diagnostics.verify(request.headers.get(LOOPBACK_PROOF_HEADER), { method: "GET", path: url.pathname + url.search })) {
          return new Response("local diagnostics proof required", { status: 403 });
        }
        if (url.pathname === "/stats") return Response.json(stats());
        const now = Date.now();
        return Response.json([...connections.values()].map((c) => describe(c, now)));
      }
      if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });

      const address = srv.requestIP(request);
      if (!address) return new Response("no peer address", { status: 403 });
      const sessionId = request.headers.get("mcp-session-id");
      if (!sessionId) {
        if (request.method !== "POST") return new Response("missing Mcp-Session-Id", { status: 400 });
        return open(request, address.port);
      }
      const connection = connections.get(sessionId);
      // 404 tells a client to start a new session (Streamable HTTP spec).
      if (!connection) return new Response("unknown session", { status: 404 });
      if (!(await fromSameProcess(connection, address.port))) {
        log(`refused a request for ${connection.identity.harness} pid ${connection.identity.pid} from another process`);
        return new Response("this session belongs to another process", { status: 403 });
      }
      if (connection.inFlight >= maxInFlight) {
        return new Response("too many requests in flight for this session", { status: 429 });
      }
      connection.inFlight += 1;
      connection.requests += 1;
      connection.lastRequestAt = Date.now();
      try {
        return openEventStream(await connection.transport.handleRequest(request));
      } finally {
        connection.inFlight -= 1;
        connection.lastRequestAt = Date.now();
      }
    },
  });

  const reap = () => {
    const now = Date.now();
    for (const connection of connections.values()) {
      if (!isProcessAlive(connection.identity.harnessPid)) {
        void close(connection, `harness pid ${connection.identity.harnessPid} exited`);
      } else if (idleTimeoutMs > 0 && connection.identity.harness === "codex" && connection.inFlight === 0
        && connection.context.scope.flights.size === 0 && now - connection.lastRequestAt > idleTimeoutMs) {
        // A long-lived Codex app-server keeps a session open for every thread
        // it ever ran; the process staying alive says nothing about them.
        // Codex reopens a dropped session on its next call. Other harnesses
        // run one session per process, which the exit check above covers;
        // Claude reconnects too, but tells the model the server disconnected.
        void close(connection, `idle ${Math.round((now - connection.lastRequestAt) / 1000)}s`);
      }
    }
  };
  const port = required(httpServer.port, "HTTP port");
  const keyFile = sharedMcpKeyFile(resolveOpenScoutStateDirectory(baseEnv), port);
  try { publishLoopbackKey(keyFile, diagnostics.key); }
  catch (error) { lag.stop(); httpServer.stop(true); throw error; }
  const reaper = setInterval(reap, options.reapIntervalMs ?? 15_000);
  reaper.unref?.();
  // Pin deferred chunks and MCP App HTML bundles in memory shortly after boot so
  // a later CLI rebuild on disk never causes ENOENT or digest mismatches in-flight.
  const preloadTimer = baseEnv.OPENSCOUT_MCP_PRELOAD !== "0" ? scheduleDeferredModules() : null;

  let stopping = false;
  return {
    url: `http://${options.host ?? "127.0.0.1"}:${port}/mcp`,
    port,
    connections: () => [...connections.values()],
    stats,
    stop: async () => {
      if (stopping) return;
      stopping = true;
      if (preloadTimer) clearTimeout(preloadTimer);
      rmSync(keyFile, { force: true });
      clearInterval(reaper);
      lag.stop();
      await Promise.all([...connections.values()].map((c) => close(c, "server stopping")));
      httpServer.stop(true);
    },
  };
}

export async function runSharedScoutMcpServer(options: SharedMcpServerOptions): Promise<void> {
  const handle = await startSharedScoutMcpServer(options);
  console.error(`[scout-mcp-shared] listening on ${handle.url}`);
  // Under scout-base: stop with it, or the port stays held and every
  // restart of the service fails.
  const parentPid = Number((options.env ?? process.env).OPENSCOUT_PARENT_PID);
  await new Promise<void>((resolve) => {
    let parentWatch: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (parentWatch) clearInterval(parentWatch);
      void handle.stop().then(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (Number.isInteger(parentPid) && parentPid > 1) {
      parentWatch = setInterval(() => {
        if (isProcessAlive(parentPid)) return;
        console.error(`[scout-mcp-shared] parent ${parentPid} exited; stopping`);
        stop();
      }, 5_000);
    }
  });
}

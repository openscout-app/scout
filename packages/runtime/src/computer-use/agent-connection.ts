import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultAgentCapabilityTokenPath,
  readAgentCapabilityToken,
  withAgentCapabilityToken,
  type ComputerAgentReply,
} from "./index.js";

/**
 * Default Unix domain socket path for Scout Computer (`~/.openscout/run/computer.sock`).
 * macOS `sun_path` is capped at 104 bytes; fall back to a short hashed path in `tmpdir()`
 * when the home path would exceed 100 bytes.
 */
export function defaultAgentSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.SCOUT_COMPUTER_SOCKET_PATH?.trim();
  if (explicit) return explicit;
  const home = env.OPENSCOUT_HOME?.trim() || env.SCOUT_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".openscout");
  const preferred = join(home, "run", "computer.sock");
  if (Buffer.byteLength(preferred, "utf8") <= 100) return preferred;
  const tag = createHash("sha256").update(home).digest("hex").slice(0, 12);
  return join(tmpdir(), `scout-computer-${tag}.sock`);
}

/**
 * Wraps a Unix stream socket speaking newline-delimited JSON (`\n`-framed) as
 * an `AgentSocketLike`. Works identically in Bun and Node (unlike Bun's
 * `WebSocket`, which does not connect to Unix sockets).
 */
export function createUnixNdjsonSocket(socketPath: string): AgentSocketLike {
  const listeners: Record<"open" | "message" | "close" | "error", Set<(event: { data?: unknown }) => void>> = {
    open: new Set(),
    message: new Set(),
    close: new Set(),
    error: new Set(),
  };
  const emit = (type: keyof typeof listeners, event: { data?: unknown } = {}) => {
    for (const listener of [...listeners[type]]) listener(event);
  };

  let buffer = "";
  const raw = createConnection({ path: socketPath });
  raw.setEncoding("utf8");
  raw.on("connect", () => emit("open"));
  raw.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) emit("message", { data: line });
      newlineIndex = buffer.indexOf("\n");
    }
  });
  raw.on("error", (error) => emit("error", { data: error }));
  raw.on("close", () => emit("close"));

  return {
    send(data: string) {
      if (raw.destroyed || !raw.writable) throw new Error("Unix socket is closed");
      raw.write(data.endsWith("\n") ? data : `${data}\n`, "utf8");
    },
    close() {
      if (!raw.destroyed) raw.destroy();
    },
    addEventListener(type, listener) {
      listeners[type].add(listener);
    },
  };
}

// The runtime's one held connection to the Scout Computer agent.
//
// The agent ties a drive lease to the WebSocket that began it and cancels the
// lease when that socket closes. A connection per call would therefore end
// every lease the moment it was begun, so the runtime keeps one socket open
// and sends every computer-use call down it. When the socket closes, every
// lease begun on it is gone: `onClose` tells the owner so it can drop what it
// kept for them.

/** Why a call got no answer from the agent. Absent when the agent answered. */
export type HeldAgentFailure = "unreachable" | "starting" | "timeout" | "closed" | "busy";

/**
 * How long a connect to the Unix socket may take. Under launchd socket
 * activation the first connect is what starts Scout Computer, so it gets far
 * longer than the TCP connect, which only ever reaches a process already up.
 */
export const DEFAULT_SOCKET_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_TCP_CONNECT_TIMEOUT_MS = 1_500;

export type HeldAgentReply = ComputerAgentReply & { failure?: HeldAgentFailure };

export type HeldAgentCall = (
  method: string,
  params?: Record<string, string>,
  options?: { timeoutMs?: number },
) => Promise<HeldAgentReply>;

/** The part of a WebSocket this needs; tests pass a fake. */
export type AgentSocketLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
};

export type HeldComputerAgentConnectionOptions = {
  /** Explicit WebSocket URL (default `ws://127.0.0.1:4319`). */
  url?: string;
  /** Optional Unix NDJSON socket path. Preferred over TCP when explicitly set or present on disk. */
  socketPath?: string;
  connect?: (url: string) => AgentSocketLike;
  connectUnix?: (socketPath: string) => AgentSocketLike;
  /** Read per request: the agent rewrites its token each time it starts. */
  readToken?: () => Promise<string | undefined>;
  /** TCP connect timeout (default 1.5 s). */
  connectTimeoutMs?: number;
  /** Unix socket connect timeout (default 10 s): the connect may be what starts Scout Computer. */
  socketConnectTimeoutMs?: number;
  defaultTimeoutMs?: number;
  /** Calls waiting for a connection or an answer; one more is refused as busy. */
  maxPending?: number;
};

type OpenResult = { socket: AgentSocketLike } | { socket: null; timedOut: boolean };

type Waiter = { resolve: (reply: HeldAgentReply) => void; timer: ReturnType<typeof setTimeout> };

export class HeldComputerAgentConnection {
  private socket?: AgentSocketLike;
  private connecting?: Promise<AgentSocketLike | null>;
  private readonly waiters = new Map<string, Waiter>();
  private readonly closeListeners = new Set<() => void>();
  private outstanding = 0;
  private readonly url: string;
  private readonly socketPath: string | null;
  private readonly preferUnixOnly: boolean;
  private readonly connect: (url: string) => AgentSocketLike;
  private readonly connectUnix: (socketPath: string) => AgentSocketLike;
  private readonly readToken: () => Promise<string | undefined>;
  private readonly connectTimeoutMs: number;
  private readonly socketConnectTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxPending: number;
  private lastEndpointDescription: string;
  private lastOpenFailure: "unreachable" | "starting" = "unreachable";

  constructor(options: HeldComputerAgentConnectionOptions = {}) {
    this.url = options.url ?? `ws://127.0.0.1:${Number(process.env.SCOUT_COMPUTER_PORT ?? 4319)}`;
    const explicitSocket = options.socketPath?.trim() || process.env.SCOUT_COMPUTER_SOCKET_PATH?.trim() || null;
    this.preferUnixOnly = Boolean(explicitSocket && !options.url);
    this.socketPath = explicitSocket ?? (options.url || options.connect ? null : defaultAgentSocketPath());
    this.connect = options.connect ?? ((url) => new WebSocket(url) as unknown as AgentSocketLike);
    this.connectUnix = options.connectUnix ?? createUnixNdjsonSocket;
    this.readToken = options.readToken ?? (() => readAgentCapabilityToken(defaultAgentCapabilityTokenPath()));
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_TCP_CONNECT_TIMEOUT_MS;
    this.socketConnectTimeoutMs = options.socketConnectTimeoutMs ?? DEFAULT_SOCKET_CONNECT_TIMEOUT_MS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
    this.maxPending = options.maxPending ?? 32;
    this.lastEndpointDescription = this.preferUnixOnly && this.socketPath ? this.socketPath : this.url;
  }

  /** True while a socket is open. A lease begun earlier lives only as long as this stays true. */
  get connected(): boolean {
    return this.socket !== undefined;
  }

  /** Runs each time an open socket closes, after its unanswered calls have failed. */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  /** Never throws. Connects on demand; a closed socket is reopened by the next call. */
  readonly call: HeldAgentCall = async (method, params = {}, options = {}) => {
    if (this.outstanding >= this.maxPending) {
      return { ok: false, failure: "busy", error: "The runtime has too many Scout Computer calls waiting." };
    }
    this.outstanding += 1;
    try {
      const socket = await this.ensureConnected();
      if (!socket) {
        return this.lastOpenFailure === "starting"
          ? { ok: false, failure: "starting", error: `Scout Computer is starting: the connect to ${this.lastEndpointDescription} did not finish in time.` }
          : { ok: false, failure: "unreachable", error: `Scout Computer agent is not reachable at ${this.lastEndpointDescription}.` };
      }
      const token = await this.readToken().catch(() => undefined);
      if (this.socket !== socket) return { ok: false, failure: "closed", error: "Scout Computer agent connection closed." };
      const id = `scout-runtime-${randomUUID()}`;
      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      return await new Promise<HeldAgentReply>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(id);
          resolve({ ok: false, failure: "timeout", error: `Scout Computer agent did not answer ${method} in time.` });
        }, timeoutMs);
        this.waiters.set(id, { resolve, timer });
        try {
          socket.send(JSON.stringify({ id, method, params: withAgentCapabilityToken(params, token) }));
        } catch {
          clearTimeout(timer);
          this.waiters.delete(id);
          resolve({ ok: false, failure: "closed", error: "Scout Computer agent connection closed." });
        }
      });
    } finally {
      this.outstanding -= 1;
    }
  };

  /** Closes the socket. The agent then cancels every lease begun on it. */
  close(): void {
    const socket = this.socket;
    if (!socket) return;
    this.dropSocket(socket);
    try { socket.close(1000, "runtime closed"); } catch { /* already closed */ }
  }

  private ensureConnected(): Promise<AgentSocketLike | null> {
    if (this.socket) return Promise.resolve(this.socket);
    this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  /** Which transport the next connect tries first. */
  get transport(): "unix" | "tcp" {
    return this.socketPath && (this.preferUnixOnly || existsSync(this.socketPath)) ? "unix" : "tcp";
  }

  // The socket when it exists on disk (launchd holds it and starts Scout
  // Computer on connect), else TCP. A socket connect that runs out of time
  // means Scout Computer is starting, not that it is missing.
  private async open(): Promise<AgentSocketLike | null> {
    this.lastOpenFailure = "unreachable";
    if (this.transport === "unix") {
      this.lastEndpointDescription = this.socketPath!;
      const unix = await this.openWith(() => this.connectUnix(this.socketPath!), this.socketConnectTimeoutMs);
      if (unix.socket) return unix.socket;
      if (unix.timedOut) this.lastOpenFailure = "starting";
      if (this.preferUnixOnly) return null;
      this.lastEndpointDescription = `${this.socketPath} or ${this.url}`;
      return (await this.openWith(() => this.connect(this.url), this.connectTimeoutMs)).socket;
    }
    this.lastEndpointDescription = this.url;
    return (await this.openWith(() => this.connect(this.url), this.connectTimeoutMs)).socket;
  }

  private openWith(factory: () => AgentSocketLike, timeoutMs: number): Promise<OpenResult> {
    return new Promise((resolve) => {
      let settled = false;
      let socket: AgentSocketLike | undefined;
      const fail = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket?.close(); } catch { /* never opened */ }
        resolve({ socket: null, timedOut });
      };
      const timer = setTimeout(() => fail(true), timeoutMs);
      try {
        socket = factory();
      } catch {
        fail(false);
        return;
      }
      const opened = socket;
      opened.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = opened;
        resolve({ socket: opened });
      });
      opened.addEventListener("message", (event) => this.onMessage(event.data));
      opened.addEventListener("error", () => { if (settled) this.dropSocket(opened); else fail(false); });
      opened.addEventListener("close", () => { if (settled) this.dropSocket(opened); else fail(false); });
    });
  }

  private onMessage(data: unknown): void {
    let frame: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    try { frame = JSON.parse(String(data)); } catch { return; }
    if (!frame || typeof frame.id !== "string") return;
    const waiter = this.waiters.get(frame.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(frame.id);
    const result = frame.result && typeof frame.result === "object" && !Array.isArray(frame.result)
      ? Object.fromEntries(Object.entries(frame.result as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : undefined;
    waiter.resolve({ ok: frame.ok === true, ...(result ? { result } : {}), ...(typeof frame.error === "string" ? { error: frame.error } : {}) });
  }

  private dropSocket(socket: AgentSocketLike): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, failure: "closed", error: "Scout Computer agent connection closed." });
    }
    this.waiters.clear();
    for (const listener of [...this.closeListeners]) {
      try { listener(); } catch { /* a listener must not stop the others */ }
    }
  }
}

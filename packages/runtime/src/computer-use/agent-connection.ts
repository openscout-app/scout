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
export type HeldAgentFailure = "unreachable" | "timeout" | "closed" | "busy";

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
  connectTimeoutMs?: number;
  defaultTimeoutMs?: number;
  /** Cooldown before retrying an unresponsive Unix socket after falling back to TCP (default 30s). */
  unixFallbackCooldownMs?: number;
  /** Cap on the first unconfirmed RPC over Unix before failing over to TCP (default 1500ms). */
  unixProbeTimeoutMs?: number;
  /** Clock override for tests. */
  now?: () => number;
  /** Calls waiting for a connection or an answer; one more is refused as busy. */
  maxPending?: number;
};

type Waiter = { resolve: (reply: HeldAgentReply) => void; timer: ReturnType<typeof setTimeout> };

export class HeldComputerAgentConnection {
  private socket?: AgentSocketLike;
  private socketTransport: "unix" | "tcp" | null = null;
  private socketConfirmed = false;
  private unixBackoffUntil = 0;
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
  private readonly defaultTimeoutMs: number;
  private readonly unixFallbackCooldownMs: number;
  private readonly unixProbeTimeoutMs: number;
  private readonly now: () => number;
  private readonly maxPending: number;
  private lastEndpointDescription: string;

  constructor(options: HeldComputerAgentConnectionOptions = {}) {
    this.url = options.url ?? `ws://127.0.0.1:${Number(process.env.SCOUT_COMPUTER_PORT ?? 4319)}`;
    const explicitSocket = options.socketPath?.trim() || process.env.SCOUT_COMPUTER_SOCKET_PATH?.trim() || null;
    this.preferUnixOnly = Boolean(explicitSocket && !options.url);
    this.socketPath = explicitSocket ?? (options.url || options.connect ? null : defaultAgentSocketPath());
    this.connect = options.connect ?? ((url) => new WebSocket(url) as unknown as AgentSocketLike);
    this.connectUnix = options.connectUnix ?? createUnixNdjsonSocket;
    this.readToken = options.readToken ?? (() => readAgentCapabilityToken(defaultAgentCapabilityTokenPath()));
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1_500;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
    this.unixFallbackCooldownMs = options.unixFallbackCooldownMs ?? 30_000;
    this.unixProbeTimeoutMs = options.unixProbeTimeoutMs ?? 1_500;
    this.now = options.now ?? Date.now;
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
      if (!socket) return { ok: false, failure: "unreachable", error: `Scout Computer agent is not reachable at ${this.lastEndpointDescription}.` };
      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      const isUnconfirmedUnix = this.socketTransport === "unix" && !this.socketConfirmed && !this.preferUnixOnly;
      const attemptTimeoutMs = isUnconfirmedUnix ? Math.min(timeoutMs, this.unixProbeTimeoutMs) : timeoutMs;
      const reply = await this.sendOnSocket(socket, method, params, attemptTimeoutMs);
      if (
        reply.failure === "timeout"
        && isUnconfirmedUnix
        && this.socket === socket
        && !this.socketConfirmed
      ) {
        // A launchd-owned Unix socket can accept connect() even when no agent
        // thread is reading it. Because no frame has ever arrived on this
        // socket (so no lease can exist on it), back off Unix briefly and fail
        // over cleanly to the loopback WebSocket endpoint.
        this.unixBackoffUntil = this.now() + this.unixFallbackCooldownMs;
        this.dropSocket(socket);
        try { socket.close(1000, "unix unresponsive"); } catch { /* already closed */ }
        const fallback = await this.ensureConnected();
        if (!fallback) return reply;
        return await this.sendOnSocket(fallback, method, params, timeoutMs);
      }
      return reply;
    } finally {
      this.outstanding -= 1;
    }
  };

  private async sendOnSocket(
    socket: AgentSocketLike,
    method: string,
    params: Record<string, string>,
    timeoutMs: number,
  ): Promise<HeldAgentReply> {
    const token = await this.readToken().catch(() => undefined);
    if (this.socket !== socket) return { ok: false, failure: "closed", error: "Scout Computer agent connection closed." };
    const id = `scout-runtime-${randomUUID()}`;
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
  }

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

  private async open(): Promise<AgentSocketLike | null> {
    const canTryUnix = Boolean(
      this.socketPath
      && (this.preferUnixOnly || (existsSync(this.socketPath) && this.now() >= this.unixBackoffUntil)),
    );
    if (canTryUnix) {
      const unixTimeoutMs = this.preferUnixOnly ? this.connectTimeoutMs : Math.min(this.connectTimeoutMs, 400);
      this.lastEndpointDescription = this.socketPath!;
      const unixSocket = await this.openWith(() => this.connectUnix(this.socketPath!), "unix", unixTimeoutMs);
      if (unixSocket || this.preferUnixOnly) return unixSocket;
      this.lastEndpointDescription = `${this.socketPath} or ${this.url}`;
      return this.openWith(() => this.connect(this.url), "tcp", this.connectTimeoutMs);
    }
    this.lastEndpointDescription = this.url;
    return this.openWith(() => this.connect(this.url), "tcp", this.connectTimeoutMs);
  }

  private openWith(
    factory: () => AgentSocketLike,
    transport: "unix" | "tcp",
    timeoutMs = this.connectTimeoutMs,
  ): Promise<AgentSocketLike | null> {
    return new Promise((resolve) => {
      let settled = false;
      let socket: AgentSocketLike | undefined;
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket?.close(); } catch { /* never opened */ }
        resolve(null);
      };
      const timer = setTimeout(fail, timeoutMs);
      try {
        socket = factory();
      } catch {
        fail();
        return;
      }
      const opened = socket;
      opened.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = opened;
        this.socketTransport = transport;
        this.socketConfirmed = false;
        resolve(opened);
      });
      opened.addEventListener("message", (event) => this.onMessage(opened, event.data));
      opened.addEventListener("error", () => { if (settled) this.dropSocket(opened); else fail(); });
      opened.addEventListener("close", () => { if (settled) this.dropSocket(opened); else fail(); });
    });
  }

  private onMessage(socket: AgentSocketLike, data: unknown): void {
    let frame: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    try { frame = JSON.parse(String(data)); } catch { return; }
    if (!frame || typeof frame.id !== "string") return;
    if (this.socket === socket) {
      this.socketConfirmed = true;
    }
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
    this.socketTransport = null;
    this.socketConfirmed = false;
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

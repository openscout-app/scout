import { randomUUID } from "node:crypto";

import {
  defaultAgentCapabilityTokenPath,
  readAgentCapabilityToken,
  withAgentCapabilityToken,
  type ComputerAgentReply,
} from "./index.js";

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
  url?: string;
  connect?: (url: string) => AgentSocketLike;
  /** Read per request: the agent rewrites its token each time it starts. */
  readToken?: () => Promise<string | undefined>;
  connectTimeoutMs?: number;
  defaultTimeoutMs?: number;
  /** Calls waiting for a connection or an answer; one more is refused as busy. */
  maxPending?: number;
};

type Waiter = { resolve: (reply: HeldAgentReply) => void; timer: ReturnType<typeof setTimeout> };

export class HeldComputerAgentConnection {
  private socket?: AgentSocketLike;
  private connecting?: Promise<AgentSocketLike | null>;
  private readonly waiters = new Map<string, Waiter>();
  private readonly closeListeners = new Set<() => void>();
  private outstanding = 0;
  private readonly url: string;
  private readonly connect: (url: string) => AgentSocketLike;
  private readonly readToken: () => Promise<string | undefined>;
  private readonly connectTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxPending: number;

  constructor(options: HeldComputerAgentConnectionOptions = {}) {
    this.url = options.url ?? `ws://127.0.0.1:${Number(process.env.SCOUT_COMPUTER_PORT ?? 4319)}`;
    this.connect = options.connect ?? ((url) => new WebSocket(url) as unknown as AgentSocketLike);
    this.readToken = options.readToken ?? (() => readAgentCapabilityToken(defaultAgentCapabilityTokenPath()));
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1_500;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
    this.maxPending = options.maxPending ?? 32;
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
      if (!socket) return { ok: false, failure: "unreachable", error: `Scout Computer agent is not reachable at ${this.url}.` };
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

  private open(): Promise<AgentSocketLike | null> {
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
      const timer = setTimeout(fail, this.connectTimeoutMs);
      try {
        socket = this.connect(this.url);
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
        resolve(opened);
      });
      opened.addEventListener("message", (event) => this.onMessage(event.data));
      opened.addEventListener("error", () => { if (settled) this.dropSocket(opened); else fail(); });
      opened.addEventListener("close", () => { if (settled) this.dropSocket(opened); else fail(); });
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

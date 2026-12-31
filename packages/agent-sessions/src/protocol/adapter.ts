// Adapter interface — the contract any backend must implement to work with
// the session protocol.  An adapter wraps one agent (Claude Code, Codex,
// Gemini, a browser extension, etc.) and translates its native events into
// session protocol primitives.
//
// The embedding runtime instantiates adapters and wires their events to
// consumers.  The adapter never touches networking or transport — it only
// speaks primitives.

import type {
  Action,
  AgentSessionStreamEvent,
  Block,
  BlockStatus,
  Prompt,
  QuestionAnswer,
  Session,
  SessionStatus,
  Turn,
  TurnStatus,
} from "./primitives.js";

// ---------------------------------------------------------------------------
// Adapter configuration — passed by the embedding runtime when instantiating
// ---------------------------------------------------------------------------

export interface AdapterConfig {
  /** Unique session ID assigned by the embedding runtime. */
  sessionId: string;
  /** Human-readable session name. */
  name?: string;
  /** Working directory for the agent. */
  cwd?: string;
  /** Environment variables for the agent process. */
  env?: Record<string, string>;
  /** Adapter-specific options (model, endpoint, flags, etc.). */
  options?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Live input — what happened to a message sent while a turn was running
// ---------------------------------------------------------------------------

/**
 * `no_active_turn` and `refused` prove the agent took nothing. After
 * `turn_changed` or `unconfirmed` it may have, so callers must not replay the
 * message on another surface.
 */
export type AdapterLiveInputReceipt =
  | { ok: true; detail?: string }
  | {
      ok: false;
      reason: "no_active_turn" | "refused" | "turn_changed" | "unconfirmed";
      detail: string;
    };

// ---------------------------------------------------------------------------
// Adapter interface
// ---------------------------------------------------------------------------

export interface Adapter {
  /** Adapter type identifier (e.g. "claude-code", "ollama", "chatgpt-web"). */
  readonly type: string;

  /** Current session snapshot. */
  readonly session: Session;

  /**
   * Start the adapter — connect to the agent, spawn the process, etc.
   * The adapter should emit a session:update event when ready.
   */
  start(): Promise<void>;

  /**
   * Send a user prompt to the agent.  The adapter translates this into
   * whatever the native backend expects and begins emitting turn/block
   * deltas as the response streams in.
   */
  send(prompt: Prompt): void;

  /**
   * Give the running turn new guidance without stopping it. Resolves when the
   * agent acknowledges the message. Adapters whose backend has no native
   * mid-turn input omit this.
   */
  steer?(prompt: Prompt): Promise<AdapterLiveInputReceipt>;

  /**
   * Queue a message for the agent to take up once its current work is done.
   * Same receipt contract as `steer`; use `send` when no turn is running.
   */
  followUp?(prompt: Prompt): Promise<AdapterLiveInputReceipt>;

  /**
   * Route an answer for a QuestionBlock back to the underlying agent.
   * Adapters that do not support interactive questions can omit this.
   */
  answerQuestion?(answer: QuestionAnswer): void;

  /**
   * Interrupt the current turn (user hit Stop).
   */
  interrupt(): void;

  /**
   * Shut down the adapter — kill the process, close connections, clean up.
   * Called when the session is removed or the embedding runtime is shutting down.
   */
  shutdown(): Promise<void>;

  /**
   * Relay an approval decision to the underlying agent.
   * Called by the embedding runtime after version validation passes.
   * Adapters that don't support approvals can ignore this (optional).
   */
  decide?(turnId: string, blockId: string, decision: "approve" | "deny", reason?: string, options?: { scope?: "once" | "always" }): void;

  // -- Event emitter surface ------------------------------------------------

  on(event: "event", listener: (e: AgentSessionStreamEvent) => void): void;
  on(event: "error", listener: (e: Error) => void): void;

  off(event: "event", listener: (e: AgentSessionStreamEvent) => void): void;
  off(event: "error", listener: (e: Error) => void): void;
}

// ---------------------------------------------------------------------------
// Adapter factory — how the embedding runtime discovers and instantiates adapters
// ---------------------------------------------------------------------------

/**
 * Each adapter ships as a factory function.  The embedding runtime calls it
 * with config, gets back an Adapter instance.  Adapter authors export this
 * from their package.
 *
 * Example:
 *   export const createAdapter: AdapterFactory = (config) => new ClaudeCodeAdapter(config);
 */
export type AdapterFactory = (config: AdapterConfig) => Adapter | Promise<Adapter>;

// ---------------------------------------------------------------------------
// BaseAdapter — optional helper that wires up the EventEmitter boilerplate
// ---------------------------------------------------------------------------

type ListenerArgs =
  | [event: "event", listener: (event: AgentSessionStreamEvent) => void]
  | [event: "error", listener: (error: Error) => void];

export abstract class BaseAdapter implements Adapter {
  abstract readonly type: string;

  readonly session: Session;

  private eventListeners = new Set<(e: AgentSessionStreamEvent) => void>();
  private errorListeners = new Set<(e: Error) => void>();

  constructor(protected config: AdapterConfig) {
    this.session = {
      id: config.sessionId,
      name: config.name ?? config.sessionId,
      adapterType: "",   // subclass overrides via `type`
      status: "connecting",
      cwd: config.cwd,
    };
  }

  abstract start(): Promise<void>;
  abstract send(prompt: Prompt): void;
  abstract interrupt(): void;
  abstract shutdown(): Promise<void>;

  on(event: "event", listener: (e: AgentSessionStreamEvent) => void): void;
  on(event: "error", listener: (e: Error) => void): void;
  on(...[event, listener]: ListenerArgs): void {
    if (event === "event") this.eventListeners.add(listener);
    else if (event === "error") this.errorListeners.add(listener);
  }

  off(event: "event", listener: (e: AgentSessionStreamEvent) => void): void;
  off(event: "error", listener: (e: Error) => void): void;
  off(...[event, listener]: ListenerArgs): void {
    if (event === "event") this.eventListeners.delete(listener);
    else if (event === "error") this.errorListeners.delete(listener);
  }

  /** Emit a session event. */
  protected emit(event: "event", payload: AgentSessionStreamEvent): void;
  protected emit(event: "error", payload: Error): void;
  protected emit(...[event, payload]: ["event", AgentSessionStreamEvent] | ["error", Error]): void {
    if (event === "event") {
      for (const fn of this.eventListeners) fn(payload);
    } else if (event === "error") {
      for (const fn of this.errorListeners) fn(payload);
    }
  }

  /** Convenience: update session status and emit the event. */
  protected setStatus(status: SessionStatus): void {
    this.session.status = status;
    this.session.adapterType = this.type;
    this.emit("event", { event: "session:update", session: { ...this.session } });
  }
}

type StreamBlock = { status: BlockStatus } & (
  | { type: "text" | "reasoning"; text: string }
  | { type: "action"; action: Action }
  | { type: "error"; message: string }
);

// Adapters that build a local turn directly from a stream of deltas.
export abstract class StreamingAdapter extends BaseAdapter {
  protected currentTurn: Turn | null = null;

  protected startBlock(turn: Turn, partial: StreamBlock): Block {
    const block: Block = {
      ...partial,
      id: crypto.randomUUID(),
      turnId: turn.id,
      index: turn.blocks.length,
    };
    turn.blocks.push(block);
    this.emit("event", { event: "block:start", sessionId: this.session.id, turnId: turn.id, block });
    return block;
  }

  protected emitBlockEnd(turn: Turn, block: Block, status: BlockStatus): void {
    this.emit("event", {
      event: "block:end", sessionId: this.session.id, turnId: turn.id, blockId: block.id, status,
    });
  }

  protected emitError(turn: Turn, message: string): void {
    const block = this.startBlock(turn, { type: "error", message, status: "completed" });
    this.emitBlockEnd(turn, block, "completed");
  }

  protected endTurn(turn: Turn, status: TurnStatus): void {
    turn.status = status;
    turn.endedAt = new Date().toISOString();
    this.currentTurn = null;
    this.emit("event", { event: "turn:end", sessionId: this.session.id, turnId: turn.id, status });
  }
}

// Promise.withResolvers is not available on all supported Node versions.
export type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

export function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>["resolve"] | undefined;
  let reject: Deferred<T>["reject"] | undefined;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  if (!resolve || !reject) throw new Error("Promise executor did not run");
  return { promise, resolve, reject };
}

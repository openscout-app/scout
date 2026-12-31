import { deferred } from "./protocol/adapter.js";
import { execFile } from "node:child_process";
import type {
  Adapter,
  AdapterConfig,
  AdapterFactory,
  AgentSessionStreamEvent,
  Prompt,
  QuestionAnswer,
  Session,
} from "./protocol/index.js";
import { OutboundBuffer, type SequencedEvent } from "./buffer.js";
import { StateTracker } from "./state.js";
import type { SessionState, SessionSummary } from "./state.js";

export interface SessionRegistryConfig {
  adapters: Record<string, AdapterFactory>;
  bufferCapacity?: number;
}

export interface SessionDecisionInput {
  sessionId: string;
  turnId: string;
  blockId: string;
  version: number;
  decision: "approve" | "deny";
  reason?: string;
  scope?: "once" | "always";
}

export type SessionRegistryErrorCode = "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST";

export class SessionRegistryError extends Error {
  readonly code: SessionRegistryErrorCode;

  constructor(code: SessionRegistryErrorCode, message: string) {
    super(message);
    this.name = "SessionRegistryError";
    this.code = code;
  }
}

export function isSessionRegistryError(error: unknown): error is SessionRegistryError {
  return error instanceof SessionRegistryError;
}

export class SessionRegistry {
  private sessions = new Map<string, Adapter>();
  private readonly pendingCreations = new Set<{
    sessionId: string;
    done: Promise<void>;
    cancelled: boolean;
  }>();
  private readonly submittedInterrupts = new Map<string, string>();
  private readonly submittedDecisions = new Map<string, Set<string>>();
  private listeners = new Set<(event: SequencedEvent) => void>();
  private readonly buffers = new Map<string, OutboundBuffer>();
  private readonly stateTracker = new StateTracker();

  constructor(private readonly config: SessionRegistryConfig) {}

  async createSession(
    adapterType: string,
    options?: Partial<AdapterConfig>,
  ): Promise<Session> {
    const factory = this.config.adapters[adapterType];
    if (!factory) {
      throw new Error(
        `Unknown adapter type: "${adapterType}". Registered: ${Object.keys(this.config.adapters).join(", ")}`,
      );
    }

    const sessionId = options?.sessionId ?? crypto.randomUUID();
    const config: AdapterConfig = {
      sessionId,
      name: options?.name ?? `${adapterType} session`,
      cwd: options?.cwd ?? process.cwd(),
      env: options?.env,
      options: options?.options,
    };

    const { promise: done, resolve } = deferred<void>();
    const pending = { sessionId, done, cancelled: false };
    let adapter: Adapter;
    this.pendingCreations.add(pending);
    let branch: string | undefined;
    try {
      branch = await this.detectBranch(config.cwd);
      // close/shutdown can now run while git is pending. A closed creation
      // must not construct an adapter (which may itself spawn) after that wait.
      if (pending.cancelled) throw new SessionRegistryError("CONFLICT", "Session creation closed during branch discovery.");
      adapter = await factory(config);
      if (pending.cancelled) {
        await adapter.shutdown().catch(() => undefined);
        throw new SessionRegistryError("CONFLICT", "Session creation closed during adapter loading.");
      }
    } finally {
      this.pendingCreations.delete(pending);
      resolve();
    }

    adapter.on("event", (event) => {
      this.stateTracker.trackEvent(sessionId, event);
      this.broadcast(sessionId, event);
    });
    adapter.on("error", (error) => {
      const errorEvent: AgentSessionStreamEvent = {
        event: "session:update",
        // The message rides on the update so a waiting turn can fail with it
        // at once, rather than time out.
        session: {
          ...adapter.session,
          status: "error",
          providerMeta: { ...adapter.session.providerMeta, lastError: error.message },
        },
      };
      this.stateTracker.trackEvent(sessionId, errorEvent);
      this.broadcast(sessionId, errorEvent);
      console.error(`[session-registry] adapter error (${sessionId}):`, error.message);
    });

    if (branch) {
      adapter.session.providerMeta = {
        ...adapter.session.providerMeta,
        branch,
      };
    }

    this.sessions.set(sessionId, adapter);
    this.ensureBuffer(sessionId);
    this.stateTracker.createSession(sessionId, adapter.session);

    try {
      await adapter.start();
    } catch (error) {
      // A failed start may already have spawned a provider process. Roll the
      // partially registered adapter all the way back before surfacing the
      // original startup error so callers cannot leak a child or reuse a
      // poisoned session entry.
      await adapter.shutdown().catch(() => undefined);
      this.sessions.delete(sessionId);
      this.submittedDecisions.delete(sessionId);
      this.submittedInterrupts.delete(sessionId);
      this.stateTracker.removeSession(sessionId);
      this.buffers.delete(sessionId);
      throw error;
    }

    this.stateTracker.trackEvent(sessionId, {
      event: "session:update",
      session: { ...adapter.session },
    });

    return adapter.session;
  }

  send(prompt: Prompt): void {
    const adapter = this.sessions.get(prompt.sessionId);
    if (!adapter) {
      throw new SessionRegistryError("NOT_FOUND", `No session: ${prompt.sessionId}`);
    }
    adapter.send(prompt);
  }

  interrupt(sessionId: string): void {
    const adapter = this.sessions.get(sessionId);
    if (!adapter) {
      return;
    }
    adapter.interrupt();
  }

  /** Guard a UI interruption against a newer turn and uncertain duplicate delivery. */
  interruptTurn(sessionId: string, turnId: string): void {
    const adapter = this.sessions.get(sessionId);
    if (!adapter) throw new SessionRegistryError("NOT_FOUND", `No session: ${sessionId}`);
    const snapshot = this.getSessionSnapshot(sessionId);
    const turn = snapshot?.turns.find(candidate => candidate.id === turnId);
    if (!turnId || snapshot?.currentTurnId !== turnId || turn?.status !== "streaming") {
      throw new SessionRegistryError("CONFLICT", "The requested turn is no longer active; refresh session state.");
    }
    if (this.submittedInterrupts.get(sessionId) === turnId) {
      throw new SessionRegistryError("CONFLICT", "An interruption was already submitted for this turn; wait for observed session state.");
    }
    // Reserve before forwarding. A thrown adapter call may have delivered the
    // interrupt remotely; retry must not spill into another turn.
    this.submittedInterrupts.set(sessionId, turnId);
    adapter.interrupt();
  }

  answer(answer: QuestionAnswer): void {
    const adapter = this.sessions.get(answer.sessionId);
    if (!adapter) {
      throw new SessionRegistryError("NOT_FOUND", `No session: ${answer.sessionId}`);
    }
    if (!adapter.answerQuestion) {
      throw new SessionRegistryError("BAD_REQUEST", "Adapter does not support interactive questions");
    }
    adapter.answerQuestion(answer);
  }

  decide(input: SessionDecisionInput): void {
    const adapter = this.sessions.get(input.sessionId);
    if (!adapter) {
      throw new SessionRegistryError("NOT_FOUND", `No session: ${input.sessionId}`);
    }
    if (!adapter.decide) {
      throw new SessionRegistryError("BAD_REQUEST", "Adapter does not support approvals");
    }

    const approvalVersion = this.findApprovalVersion(input.sessionId, input.turnId, input.blockId);
    if (approvalVersion == null || approvalVersion !== input.version) {
      throw new SessionRegistryError("CONFLICT", "Stale approval version");
    }

    const key = JSON.stringify([input.turnId, input.blockId, input.version]);
    const submitted = this.submittedDecisions.get(input.sessionId) ?? new Set<string>();
    if (submitted.has(key)) throw new SessionRegistryError("CONFLICT", "This approval decision was already submitted. Await the session update before deciding again.");
    // Adapters may return before a remote decision is acknowledged. Reserve the
    // exact version before forwarding, including synchronous reentrant calls.
    // A thrown/uncertain delivery does not authorize replay of the same version.
    submitted.add(key);
    this.submittedDecisions.set(input.sessionId, submitted);
    if (input.scope) {
      adapter.decide(input.turnId, input.blockId, input.decision, input.reason, { scope: input.scope });
    } else {
      adapter.decide(input.turnId, input.blockId, input.decision, input.reason);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const adapter = this.sessions.get(sessionId);
    const pending = this.cancelCreations(sessionId);
    if (!adapter) {
      if (pending.length) await Promise.all(pending);
      return;
    }

    // Stop an existing adapter immediately while joining any cancelled lookup.
    if (pending.length) await Promise.all([adapter.shutdown(), ...pending]);
    else await adapter.shutdown();
    this.sessions.delete(sessionId);
    this.submittedDecisions.delete(sessionId);
    this.submittedInterrupts.delete(sessionId);

    const closedEvent: AgentSessionStreamEvent = { event: "session:closed", sessionId };
    this.stateTracker.trackEvent(sessionId, closedEvent);
    this.broadcast(sessionId, closedEvent);
    this.stateTracker.removeSession(sessionId);
    this.buffers.delete(sessionId);
  }

  listSessions(): Session[] {
    return [...this.sessions.values()].map((adapter) => ({ ...adapter.session }));
  }

  async shutdown(): Promise<void> {
    const pending = this.cancelCreations();
    const ids = [...this.sessions.keys()];
    await Promise.allSettled([...pending, ...ids.map((sessionId) => this.closeSession(sessionId))]);
  }

  private cancelCreations(sessionId?: string): Promise<void>[] {
    return [...this.pendingCreations].filter(read => sessionId === undefined || read.sessionId === sessionId).map(read => {
      read.cancelled = true;
      // Join both branch discovery and any in-flight factory cleanup.
      return read.done;
    });
  }

  getSessionSnapshot(sessionId: string): SessionState | null {
    return this.stateTracker.getSessionState(sessionId);
  }

  getSessionSummaries(): SessionSummary[] {
    return this.stateTracker.getAllSessionSummaries();
  }

  onEvent(listener: (event: SequencedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  replay(sessionId: string, afterSeq: number): SequencedEvent[] {
    return this.buffers.get(sessionId)?.replay(afterSeq) ?? [];
  }

  currentSeq(sessionId: string): number {
    return this.buffers.get(sessionId)?.currentSeq() ?? 0;
  }

  oldestBufferedSeq(sessionId: string): number {
    return this.buffers.get(sessionId)?.oldestSeq() ?? 0;
  }

  private broadcast(sessionId: string, event: AgentSessionStreamEvent): void {
    const seq = this.ensureBuffer(sessionId).push(event);
    const sequenced: SequencedEvent = {
      seq,
      event,
      timestamp: Date.now(),
    };

    for (const listener of this.listeners) {
      listener(sequenced);
    }
  }

  private detectBranch(cwd: string | undefined): Promise<string | undefined> {
    // Portable Node+Bun async execution: the public createSession API was
    // already asynchronous. Keep the same argv, cwd, trim and failure policy.
    return new Promise(resolve => {
      try {
        execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: cwd ?? process.cwd(),
          encoding: "utf8",
        }, (error, stdout) => resolve(error ? undefined : stdout.trim()));
      } catch {
        // Not a git repo or git unavailable, as with an asynchronous failure.
        resolve(undefined);
      }
    });
  }

  private findApprovalVersion(sessionId: string, turnId: string, blockId: string): number | null {
    const snapshot = this.stateTracker.getSessionState(sessionId);
    if (!snapshot) {
      return null;
    }

    const turn = snapshot.turns.find((candidate) => candidate.id === turnId);
    if (!turn) {
      return null;
    }

    const blockState = turn.blocks.find((candidate) => candidate.block.id === blockId);
    if (!blockState || blockState.block.type !== "action") {
      return null;
    }

    if (blockState.block.action.status !== "awaiting_approval") {
      return null;
    }

    return blockState.block.action.approval?.version ?? null;
  }

  private ensureBuffer(sessionId: string): OutboundBuffer {
    let buffer = this.buffers.get(sessionId);
    if (!buffer) {
      buffer = new OutboundBuffer(this.config.bufferCapacity);
      this.buffers.set(sessionId, buffer);
    }
    return buffer;
  }
}

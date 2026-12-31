// Bridge — the local orchestrator.
//
// Runs on the user's machine.  Manages adapter instances (one per session),
// collects their Pairing events, and exposes a single WebSocket endpoint for
// the relay (or a direct phone connection) to consume.
//
// The bridge never touches API keys or provider credentials directly — those
// live inside the adapters, which run as local code on the same machine.

import { homedir } from "node:os";
import type { SessionEntry } from "./config.ts";
import { SessionRegistry } from "@openscout/agent-sessions/registry";
import type {
  AdapterConfig,
  AdapterFactory,
  Prompt,
  QuestionAnswer,
  SessionDecisionInput,
  Session,
  SequencedEvent,
  SessionState,
  SessionSummary,
} from "@openscout/agent-sessions";
import { log } from "./log.ts";

// ---------------------------------------------------------------------------
// Bridge configuration
// ---------------------------------------------------------------------------

export interface BridgeConfig {
  /** Port for the local WebSocket listener. */
  port?: number;
  sessions?: SessionEntry[];
  /** Registered adapter factories, keyed by adapter type. */
  adapters: Record<string, AdapterFactory>;
  /** Max events in the outbound ring buffer (default 500). */
  bufferCapacity?: number;
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

export class Bridge {
  private registry: SessionRegistry;
  private pendingDefaults: SessionEntry[];
  private unused = new Map<string, SessionEntry>();
  private starting?: Promise<void>;
  private draining?: Promise<void>;
  private stopped = false;

  constructor(private config: BridgeConfig) {
    this.pendingDefaults = [...(config.sessions ?? [])];
    this.registry = new SessionRegistry({
      adapters: config.adapters,
      bufferCapacity: config.bufferCapacity,
    });
  }

  // -- Session management ---------------------------------------------------

  // Health checks, push subscriptions and relay carrier connections aren't demand.
  // One admission can race another or a session.list on the same socket.
  ensureConfiguredSessions(): Promise<void> {
    if (this.draining) return this.draining.then(() => this.ensureConfiguredSessions());
    if (this.starting) return this.starting;
    if (this.stopped || !this.pendingDefaults.length) return Promise.resolve();
    this.starting = this.startDefaults().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async startDefaults() {
    for (const entry of this.pendingDefaults.splice(0)) {
      if (this.stopped) return;
      const sessionId = crypto.randomUUID();
      this.unused.set(sessionId, entry);
      try {
        await this.createSession(entry.adapter, {
          sessionId, name: entry.name, cwd: entry.cwd?.replace(/^~/, homedir()), options: entry.options,
        });
      } catch (error) {
        this.unused.delete(sessionId);
        if (!this.stopped) console.error(`[bridge] failed to start session "${entry.name}": ${String(error)}`);
      }
    }
  }

  // Once prompted or carrying a restored turn, a session belongs to its user.
  // Never infer that work is disposable from socket count or adapter status.
  hasPersistentSessions(active: number): boolean {
    if (this.starting || this.draining) return true;
    if (!this.unused.size) return active > 0;
    this.checkRestoredTurns();
    return this.listSessions().some(session => session.status !== "closed" && !this.unused.has(session.id));
  }

  private checkRestoredTurns() {
    for (const summary of this.getSessionSummaries()) {
      if (summary.turnCount || summary.currentTurnStatus) this.unused.delete(summary.sessionId);
    }
  }

  drainUnusedDefaults(): Promise<void> {
    if (this.draining) return this.draining;
    if (this.starting || !this.unused.size) return Promise.resolve();
    this.checkRestoredTurns();
    this.draining = Promise.all([...this.unused].map(async ([id, entry]) => {
      try {
        await this.closeSession(id);
        this.pendingDefaults.push(entry);
      } catch (error) {
        console.error("[bridge] default session shutdown failed", error);
      }
    })).then(() => { this.draining = undefined; });
    return this.draining;
  }

  /** Create a new session with the given adapter type. */
  async createSession(
    adapterType: string,
    options?: Partial<AdapterConfig>,
  ): Promise<Session> {
    return this.registry.createSession(adapterType, options);
  }

  /** Send a prompt to a session. */
  send(prompt: Prompt): void {
    this.unused.delete(prompt.sessionId);
    this.registry.send(prompt);
  }

  /** Interrupt the active turn in a session. */
  interrupt(sessionId: string): void {
    this.registry.interrupt(sessionId);
  }

  interruptTurn(sessionId: string, turnId: string): void {
    this.registry.interruptTurn(sessionId, turnId);
  }

  /** Route a user's answer to a QuestionBlock back to the adapter. */
  answerQuestion(answer: QuestionAnswer): void {
    this.registry.answer(answer);
  }

  /** Shut down a single session. */
  async closeSession(sessionId: string): Promise<void> {
    this.unused.delete(sessionId);
    await this.registry.closeSession(sessionId);
  }

  /** List all active sessions. */
  listSessions(): Session[] {
    return this.registry.listSessions();
  }

  /**
   * Relay an approval decision to the adapter for a given session.
   * The registry performs the authoritative stale-version check before
   * forwarding anything to the adapter.
   */
  decide(input: SessionDecisionInput): void {
    this.registry.decide(input);
  }

  /** Shut down the bridge and all sessions. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.draining) await this.draining;
    await this.registry.shutdown();
    await this.starting;
  }

  // -- Snapshot / status ----------------------------------------------------

  /** Return the full accumulated state for a session (for reconnect). */
  getSessionSnapshot(sessionId: string): SessionState | null {
    return this.registry.getSessionSnapshot(sessionId);
  }

  /** Return lightweight summaries of all active sessions. */
  getSessionSummaries(): SessionSummary[] {
    return this.registry.getSessionSummaries();
  }

  // -- Event distribution ---------------------------------------------------

  /** Subscribe to all Pairing events from all sessions (receives SequencedEvents). */
  onEvent(listener: (event: SequencedEvent) => void): () => void {
    return this.registry.onEvent((sequenced) => {
      if (sequenced.event.event !== "block:delta") {
        log.debug("event", `seq=${sequenced.seq} ${sequenced.event.event}`);
      }
      listener(sequenced);
    });
  }

  /** Replay buffered events for one session after `afterSeq`. */
  replay(sessionId: string, afterSeq: number): SequencedEvent[] {
    return this.registry.replay(sessionId, afterSeq);
  }

  /** Highest sequence number assigned for a session (0 if no events yet). */
  currentSeq(sessionId: string): number {
    return this.registry.currentSeq(sessionId);
  }

  /** Oldest buffered sequence number for a session (0 if its buffer is empty). */
  oldestBufferedSeq(sessionId: string): number {
    return this.registry.oldestBufferedSeq(sessionId);
  }
}

export function readSyncStatus(
  bridge: Bridge,
  sessionId: string,
): {
  currentSeq: ReturnType<Bridge["currentSeq"]>;
  oldestBufferedSeq: ReturnType<Bridge["oldestBufferedSeq"]>;
} {
  return {
    currentSeq: bridge.currentSeq(sessionId),
    oldestBufferedSeq: bridge.oldestBufferedSeq(sessionId),
  };
}

export function resolveSyncSessionId(
  bridge: Bridge,
  preferredSessionId?: string,
): string | null {
  if (preferredSessionId) {
    return preferredSessionId;
  }

  let latestSessionId: string | null = null;
  let latestActivityAt = Number.NEGATIVE_INFINITY;

  for (const session of bridge.getSessionSummaries()) {
    if (session.lastActivityAt > latestActivityAt) {
      latestActivityAt = session.lastActivityAt;
      latestSessionId = session.sessionId;
    }
  }

  return latestSessionId;
}

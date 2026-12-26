// @openscout/adapters — Universal DeliveryAdapter bridge wrapping any @openscout/agent-sessions AdapterFactory.
// Deletes ~1,500 LOC of fragile hand-rolled wire parsers while gaining full protocol fidelity across
// Claude Code, Codex, Antigravity ACP, Kimi, Grok, Cursor, Devin, OpenCode, and Pi.

import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import type {
  Adapter as SessionAdapter,
  AdapterConfig,
  AdapterFactory,
  AgentSessionStreamEvent,
  Prompt,
} from "@openscout/agent-sessions";
import {
  makeError,
  type ActivityState,
  type AdapterCapabilities,
  type AdapterHandle,
  type AdapterOpenInput,
  type AdapterProbeResult,
  type AdapterSendInput,
  type AdapterSendResult,
  type DeliveryAdapter,
  type GateAnswer,
  type GateOption,
  type HarnessIdentity,
  type Session,
  type TurnEventSink,
} from "@openscout/core";

export interface BinaryCheck {
  readonly command: string;
  readonly envOverrides?: readonly string[];
  readonly extraPaths?: readonly string[];
}

export interface AgentSessionTransportOptions {
  readonly id: string;
  readonly harness: string;
  readonly priority?: number;
  readonly capabilities: AdapterCapabilities;
  readonly factory: AdapterFactory;
  readonly binaryCheck?: BinaryCheck;
  /** Whether the underlying harness enforces `sandbox: "read-only"` (defaults to true; set false to fail closed). */
  readonly supportsReadOnlySandbox?: boolean;
  readonly maxSessions?: number;
  readonly idleTimeoutMs?: number;
  readonly buildAdapterConfig: (input: AdapterOpenInput) => AdapterConfig;
  readonly extractNativeId?: (meta: Readonly<Record<string, unknown>> | undefined) => string | null;
  readonly extractPid?: (meta: Readonly<Record<string, unknown>> | undefined) => number | null;
}

interface PendingGateRef {
  readonly kind: "permission" | "question";
  readonly turnId: string;
  readonly blockId: string;
}

interface ActiveTurnContext {
  readonly flightId: string;
  readonly sink: TurnEventSink;
  readonly textBlockIds: Set<string>;
  readonly nonTextBlockIds: Set<string>;
  textOutput: string;
  ended: boolean;
}

interface ManagedEntry {
  readonly sessionId: string;
  readonly adapter: SessionAdapter;
  readonly location: string;
  readonly openedSandbox?: string;
  nativeId: string | null;
  pid: number | null;
  activity: ActivityState;
  lastActiveAt: number;
  activeTurn: ActiveTurnContext | null;
  readonly pendingGates: Map<string, PendingGateRef>;
  readonly onEvent: (event: AgentSessionStreamEvent) => void;
  readonly onError: (error: Error) => void;
}

const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;

export class AgentSessionTransport implements DeliveryAdapter {
  readonly id: string;
  readonly harness: string;
  readonly surfaceTier = "protocol" as const;
  readonly priority: number;
  readonly capabilities: AdapterCapabilities;

  private readonly factory: AdapterFactory;
  private readonly binaryCheck?: BinaryCheck;
  private readonly supportsReadOnlySandbox: boolean;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly buildAdapterConfig: (input: AdapterOpenInput) => AdapterConfig;
  private readonly extractNativeId: (meta: Readonly<Record<string, unknown>> | undefined) => string | null;
  private readonly extractPid: (meta: Readonly<Record<string, unknown>> | undefined) => number | null;

  private readonly entries = new Map<string, ManagedEntry>();
  private readonly reaperTimer: ReturnType<typeof setInterval> | null;

  constructor(options: AgentSessionTransportOptions) {
    this.id = options.id;
    this.harness = options.harness;
    this.priority = options.priority ?? 10;
    this.capabilities = options.capabilities;
    this.factory = options.factory;
    this.binaryCheck = options.binaryCheck;
    this.supportsReadOnlySandbox = options.supportsReadOnlySandbox ?? true;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.buildAdapterConfig = options.buildAdapterConfig;
    this.extractNativeId = options.extractNativeId ?? defaultExtractNativeId;
    this.extractPid = options.extractPid ?? defaultExtractPid;

    const timer = setInterval(() => {
      void this.reapIdleSessions();
    }, Math.min(60_000, Math.max(5_000, Math.floor(this.idleTimeoutMs / 3))));
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.reaperTimer = timer;
  }

  /** Used by HarnessProviders to distinguish Scout-owned live processes from external user TUIs. */
  isOwnedPid(pid: number): boolean {
    for (const entry of this.entries.values()) {
      if (entry.pid === pid) return true;
    }
    return false;
  }

  hasLiveSession(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  isBinaryInstalled(): boolean {
    if (!this.binaryCheck) return true;
    return isExecutableAvailable(this.binaryCheck);
  }

  async probe(session: Session, identity: HarnessIdentity): Promise<AdapterProbeResult> {
    const entry = this.findEntry(session.id, session.nativeId ?? identity.nativeId);
    if (entry) {
      return {
        state: "live",
        handle: this.toHandle(entry),
      };
    }

    if (this.binaryCheck && !isExecutableAvailable(this.binaryCheck)) {
      return {
        state: "unavailable",
        reason: `Harness binary "${this.binaryCheck.command}" was not found on PATH.`,
      };
    }

    return { state: "cold" };
  }

  async open(input: AdapterOpenInput): Promise<AdapterHandle> {
    if (this.binaryCheck && !isExecutableAvailable(this.binaryCheck)) {
      throw makeError("surface_unavailable", {
        message: `Harness binary "${this.binaryCheck.command}" was not found on PATH.`,
      });
    }
    if (input.constraints.sandbox === "read-only" && !this.supportsReadOnlySandbox) {
      throw makeError("policy_denied", {
        message: `Adapter "${this.id}" cannot enforce sandbox="read-only"; failing closed.`,
      });
    }

    // Evict oldest idle session if pool is at capacity.
    if (this.entries.size >= this.maxSessions) {
      await this.evictOneIdleSession();
    }

    const config = this.buildAdapterConfig(input);
    const adapter = await this.factory(config);

    const entry: ManagedEntry = {
      sessionId: input.session.id,
      adapter,
      location: `${this.id}:${input.session.id.slice(0, 12)}`,
      openedSandbox: input.constraints.sandbox,
      nativeId: input.mode === "fork" || input.mode === "new" ? null : (input.session.nativeId ?? input.identity.nativeId),
      pid: null,
      activity: "idle",
      lastActiveAt: Date.now(),
      activeTurn: null,
      pendingGates: new Map(),
      onEvent: () => {},
      onError: () => {},
    };

    const onEvent = (event: AgentSessionStreamEvent) => this.handleAdapterEvent(entry, event);
    const onError = (error: Error) => this.handleAdapterError(entry, error);
    (entry as { onEvent: typeof onEvent }).onEvent = onEvent;
    (entry as { onError: typeof onError }).onError = onError;

    adapter.on("event", onEvent);
    adapter.on("error", onError);

    try {
      await adapter.start();
    } catch (err) {
      adapter.off("event", onEvent);
      adapter.off("error", onError);
      try {
        await adapter.shutdown();
      } catch {
        // Ignore cleanup failure after failed start.
      }
      throw err;
    }

    // Capture any nativeId / pid already populated on adapter.session (or pre-generated in config.options) after start().
    const meta = adapter.session.providerMeta as Readonly<Record<string, unknown>> | undefined;
    const preGeneratedId =
      typeof config.options?.claudeSessionId === "string" && config.options.claudeSessionId.trim()
        ? config.options.claudeSessionId.trim()
        : null;
    const initialNativeId = this.extractNativeId(meta) ?? preGeneratedId;
    if (initialNativeId) entry.nativeId = initialNativeId;
    const initialPid = this.extractPid(meta);
    if (initialPid) entry.pid = initialPid;

    this.entries.set(input.session.id, entry);
    return this.toHandle(entry);
  }

  async send(handle: AdapterHandle, input: AdapterSendInput, sink: TurnEventSink): Promise<AdapterSendResult> {
    const entry = this.entries.get(handle.sessionId);
    if (!entry) {
      return {
        accepted: false,
        code: "surface_unavailable",
        message: `Live session handle "${handle.sessionId}" is no longer open.`,
        nothingSent: true,
      };
    }

    // Fail closed if caller tightens sandbox to "read-only" on a reused handle that wasn't opened read-only.
    if (input.constraints.sandbox === "read-only" && (!this.supportsReadOnlySandbox || entry.openedSandbox !== "read-only")) {
      return {
        accepted: false,
        code: "policy_denied",
        message: `Live handle "${handle.location}" cannot enforce requested sandbox="read-only" (opened with "${entry.openedSandbox ?? "unrestricted"}").`,
        nothingSent: true,
      };
    }

    const prompt: Prompt = {
      sessionId: entry.sessionId,
      clientMessageId: input.messageId,
      text: input.body,
    };

    // Handle mid-turn live steer / followUp natively when supported by the underlying adapter.
    if (entry.activity === "busy" && input.mode === "steer" && entry.adapter.steer) {
      await input.beforeWrite();
      const receipt = await entry.adapter.steer(prompt);
      if (!receipt.ok) {
        const nothingSent = receipt.reason === "no_active_turn" || receipt.reason === "refused";
        return {
          accepted: false,
          code: nothingSent ? "session_busy" : "uncertain_delivery",
          message: receipt.detail,
          nothingSent,
        };
      }
      entry.lastActiveAt = Date.now();
      return {
        accepted: true,
        nativeId: entry.nativeId,
        deliveredOnly: true,
      };
    }

    if (entry.activity === "busy" && input.mode === "queue" && entry.adapter.followUp) {
      await input.beforeWrite();
      const receipt = await entry.adapter.followUp(prompt);
      if (!receipt.ok) {
        const nothingSent = receipt.reason === "no_active_turn" || receipt.reason === "refused";
        return {
          accepted: false,
          code: nothingSent ? "session_busy" : "uncertain_delivery",
          message: receipt.detail,
          nothingSent,
        };
      }
      entry.lastActiveAt = Date.now();
      return {
        accepted: true,
        nativeId: entry.nativeId,
        deliveredOnly: true,
      };
    }

    // Standard submit / resume / fork / new turn.
    entry.activeTurn = {
      flightId: input.flightId,
      sink,
      textBlockIds: new Set(),
      nonTextBlockIds: new Set(),
      textOutput: "",
      ended: false,
    };
    entry.activity = "busy";
    entry.lastActiveAt = Date.now();

    try {
      await input.beforeWrite();
      entry.adapter.send(prompt);
      if (entry.nativeId) {
        sink({ type: "bound", nativeId: entry.nativeId });
      }
      return {
        accepted: true,
        nativeId: entry.nativeId,
      };
    } catch (err) {
      entry.activeTurn = null;
      entry.activity = "idle";
      return {
        accepted: false,
        code: "uncertain_delivery",
        message: err instanceof Error ? err.message : String(err),
        nothingSent: false,
      };
    }
  }

  async answer(handle: AdapterHandle, gateId: string, answer: GateAnswer): Promise<void> {
    const entry = this.entries.get(handle.sessionId);
    if (!entry) {
      throw new Error(`Live session "${handle.sessionId}" not found for gate answer.`);
    }
    const pending = entry.pendingGates.get(gateId);
    if (!pending) {
      throw new Error(`Pending gate "${gateId}" not found on adapter "${this.id}".`);
    }

    if (pending.kind === "permission") {
      if (!entry.adapter.decide) {
        throw new Error(`Adapter "${this.id}" does not support permission decisions.`);
      }
      entry.adapter.decide(
        pending.turnId,
        pending.blockId,
        answer.decision ?? "approve",
        answer.reason,
        answer.scope ? { scope: answer.scope } : undefined,
      );
    } else {
      if (!entry.adapter.answerQuestion) {
        throw new Error(`Adapter "${this.id}" does not support interactive questions.`);
      }
      const answers =
        answer.selected && answer.selected.length > 0
          ? [...answer.selected]
          : answer.text
            ? [answer.text]
            : [];
      entry.adapter.answerQuestion({
        sessionId: entry.sessionId,
        blockId: pending.blockId,
        answer: answers,
      });
    }

    entry.pendingGates.delete(gateId);
    entry.activity = "busy";
    entry.lastActiveAt = Date.now();
  }

  async interrupt(handle: AdapterHandle): Promise<void> {
    const entry = this.entries.get(handle.sessionId);
    if (!entry) return;
    entry.adapter.interrupt();
  }

  async close(handle: AdapterHandle): Promise<void> {
    const entry = this.entries.get(handle.sessionId);
    if (!entry) return;
    await this.disposeEntry(entry);
  }

  async shutdown(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
    }
    const list = [...this.entries.values()];
    await Promise.allSettled(list.map((e) => this.disposeEntry(e)));
  }

  // -------------------------------------------------------------------------
  // Event translation: AgentSessionStreamEvent -> core TurnEvent
  // -------------------------------------------------------------------------

  private handleAdapterEvent(entry: ManagedEntry, event: AgentSessionStreamEvent): void {
    entry.lastActiveAt = Date.now();

    switch (event.event) {
      case "session:update": {
        const meta = event.session.providerMeta as Readonly<Record<string, unknown>> | undefined;
        const nativeId = this.extractNativeId(meta);
        const pid = this.extractPid(meta);
        if (pid) entry.pid = pid;
        if (nativeId && nativeId !== entry.nativeId) {
          entry.nativeId = nativeId;
          entry.activeTurn?.sink({
            type: "bound",
            nativeId,
            observedRuntime: event.session.model ? { model: event.session.model } : undefined,
          });
        }
        if (event.session.status === "closed" || event.session.status === "error") {
          this.entries.delete(entry.sessionId);
        }
        return;
      }

      case "session:closed": {
        if (entry.activeTurn && !entry.activeTurn.ended) {
          entry.activeTurn.ended = true;
          entry.activeTurn.sink({
            type: "ended",
            status: "failed",
            errorCode: "turn_failed",
            errorMessage: "Harness session closed before completing the turn.",
            output: entry.activeTurn.textOutput || null,
            nativeId: entry.nativeId,
          });
          entry.activeTurn = null;
        }
        entry.activity = "idle";
        this.entries.delete(entry.sessionId);
        return;
      }

      case "turn:start": {
        entry.activity = "busy";
        entry.activeTurn?.sink({
          type: "accepted",
          nativeTurnId: event.turn.id,
        });
        return;
      }

      case "block:start": {
        if (event.block.type === "text" && entry.activeTurn) {
          entry.activeTurn.textBlockIds.add(event.block.id);
          if (event.block.text) {
            entry.activeTurn.textOutput += event.block.text;
            entry.activeTurn.sink({ type: "delta", text: event.block.text });
          }
        } else if (event.block.type === "question" && entry.activeTurn) {
          entry.activeTurn.nonTextBlockIds.add(event.block.id);
          const gateId = `gate_${randomUUID().slice(0, 12)}`;
          entry.pendingGates.set(gateId, {
            kind: "question",
            turnId: event.turnId,
            blockId: event.block.id,
          });
          entry.activity = "waiting";
          const options: GateOption[] = (event.block.options ?? []).map((opt) => ({
            id: opt.label,
            label: opt.label,
            description: opt.description,
          }));
          entry.activeTurn.sink({
            type: "waiting",
            gateId,
            kind: "question",
            prompt: event.block.question,
            options,
            metadata: { turnId: event.turnId, blockId: event.block.id, multiSelect: event.block.multiSelect },
          });
        } else if (entry.activeTurn) {
          // Track reasoning / action / error blocks so their deltas are never mixed into final text output.
          entry.activeTurn.nonTextBlockIds.add(event.block.id);
        }
        return;
      }

      case "block:delta": {
        if (event.text && entry.activeTurn && !entry.activeTurn.nonTextBlockIds.has(event.blockId)) {
          entry.activeTurn.textOutput += event.text;
          entry.activeTurn.sink({ type: "delta", text: event.text });
        }
        return;
      }

      case "block:action:approval": {
        if (entry.activeTurn) {
          const gateId = `gate_${randomUUID().slice(0, 12)}`;
          entry.pendingGates.set(gateId, {
            kind: "permission",
            turnId: event.turnId,
            blockId: event.blockId,
          });
          entry.activity = "waiting";
          entry.activeTurn.sink({
            type: "waiting",
            gateId,
            kind: "permission",
            prompt: event.approval.description ?? "Tool execution requires operator approval.",
            options: [
              { id: "approve", label: "Approve once" },
              ...(event.approval.acpToolCall?.offersAllowAlways ? [{ id: "approve_always", label: "Always approve" }] : []),
              { id: "deny", label: "Deny" },
            ],
            metadata: {
              turnId: event.turnId,
              blockId: event.blockId,
              risk: event.approval.risk,
              acpToolCall: event.approval.acpToolCall,
            },
          });
        }
        return;
      }

      case "turn:end": {
        entry.activity = "idle";
        entry.pendingGates.clear();
        const turn = entry.activeTurn;
        if (turn && !turn.ended) {
          turn.ended = true;
          entry.activeTurn = null;
          const mappedStatus =
            event.status === "completed"
              ? "completed"
              : event.status === "stopped"
                ? "cancelled"
                : "failed";
          turn.sink({
            type: "ended",
            status: mappedStatus,
            output: turn.textOutput || null,
            errorCode: mappedStatus === "failed" ? "turn_failed" : mappedStatus === "cancelled" ? "cancelled" : undefined,
            nativeId: entry.nativeId,
          });
        }
        return;
      }

      case "turn:error": {
        entry.activity = "idle";
        entry.pendingGates.clear();
        const turn = entry.activeTurn;
        if (turn && !turn.ended) {
          turn.ended = true;
          entry.activeTurn = null;
          turn.sink({
            type: "ended",
            status: "failed",
            output: turn.textOutput || null,
            errorCode: "turn_failed",
            errorMessage: event.message,
            nativeId: entry.nativeId,
          });
        }
        return;
      }
    }
  }

  private handleAdapterError(entry: ManagedEntry, error: Error): void {
    entry.activity = "idle";
    entry.pendingGates.clear();
    if (entry.adapter.session.status === "error" || entry.adapter.session.status === "closed") {
      this.entries.delete(entry.sessionId);
    }
    const turn = entry.activeTurn;
    if (turn && !turn.ended) {
      turn.ended = true;
      entry.activeTurn = null;
      turn.sink({
        type: "ended",
        status: "failed",
        output: turn.textOutput || null,
        errorCode: "turn_failed",
        errorMessage: error.message,
        nativeId: entry.nativeId,
      });
    }
  }

  private findEntry(sessionId: string, nativeId: string | null): ManagedEntry | undefined {
    const direct = this.entries.get(sessionId);
    if (direct) return direct;
    if (nativeId) {
      for (const entry of this.entries.values()) {
        if (entry.nativeId === nativeId) return entry;
      }
    }
    return undefined;
  }

  private toHandle(entry: ManagedEntry): AdapterHandle {
    return {
      adapterId: this.id,
      harness: this.harness,
      surfaceTier: "protocol",
      sessionId: entry.sessionId,
      nativeId: entry.nativeId,
      location: entry.location,
      activity: entry.activity,
      pid: entry.pid ?? undefined,
    };
  }

  private async disposeEntry(entry: ManagedEntry): Promise<void> {
    this.entries.delete(entry.sessionId);
    // Finalize any active turn as cancelled BEFORE detaching listeners so flights never hang `running`.
    const turn = entry.activeTurn;
    if (turn && !turn.ended) {
      turn.ended = true;
      entry.activeTurn = null;
      turn.sink({
        type: "ended",
        status: "cancelled",
        output: turn.textOutput || null,
        errorCode: "cancelled",
        errorMessage: "Live session handle was closed mid-turn.",
        nativeId: entry.nativeId,
      });
    }
    entry.adapter.off("event", entry.onEvent);
    entry.adapter.off("error", entry.onError);
    try {
      await entry.adapter.shutdown();
    } catch {
      // Ignore shutdown error during disposal.
    }
  }

  private async reapIdleSessions(): Promise<void> {
    const cutoff = Date.now() - this.idleTimeoutMs;
    for (const entry of [...this.entries.values()]) {
      if (entry.activity === "idle" && !entry.activeTurn && entry.lastActiveAt < cutoff) {
        await this.disposeEntry(entry);
      }
    }
  }

  private async evictOneIdleSession(): Promise<void> {
    let oldest: ManagedEntry | null = null;
    for (const entry of this.entries.values()) {
      if (entry.activity === "idle" && !entry.activeTurn) {
        if (!oldest || entry.lastActiveAt < oldest.lastActiveAt) {
          oldest = entry;
        }
      }
    }
    if (oldest) {
      await this.disposeEntry(oldest);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers: binary detection & metadata extraction
// ---------------------------------------------------------------------------

export function isExecutableAvailable(check: BinaryCheck): boolean {
  for (const key of check.envOverrides ?? []) {
    const explicit = process.env[key]?.trim();
    if (explicit && isExecutableFile(explicit)) return true;
  }
  if (check.command.includes("/") && isExecutableFile(check.command)) {
    return true;
  }

  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter),
    ...(check.extraPaths ?? []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(process.env.HOME ?? "", ".local", "bin"),
  ].filter(Boolean);

  for (const dir of dirs) {
    if (isExecutableFile(join(dir, check.command))) return true;
  }
  return false;
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultExtractNativeId(meta: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!meta) return null;
  for (const key of ["claudeSessionId", "threadId", "acpSessionId", "sessionId", "sessionFile"]) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  const acp = meta.acp;
  if (acp && typeof acp === "object" && !Array.isArray(acp)) {
    const acpId = (acp as Record<string, unknown>).acpSessionId;
    if (typeof acpId === "string" && acpId.trim()) return acpId.trim();
  }
  return null;
}

function defaultExtractPid(meta: Readonly<Record<string, unknown>> | undefined): number | null {
  if (!meta) return null;
  const pid = meta.pid;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 ? pid : null;
}

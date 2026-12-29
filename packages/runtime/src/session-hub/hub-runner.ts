import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { createConnection, createServer, type Server as NetServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import WebSocket from "ws";

import { extractHubCommandIdempotencyKey, HUB_COMMAND_KINDS } from "@openscout/protocol";
import type {
  HubCommandKind,
  HubCommandRecord,
  HubEventInput,
  HubHookEnvelope,
  HubRunnerHelloFrame,
  HubRunnerInboundFrame,
  HubRunnerOutboundFrame,
} from "@openscout/protocol";

import { ArtifactSidecar, pushSessionShadowRef } from "./artifact-sidecar.js";
import {
  resolveSessionHubSocketPath,
  resolveSessionHubSpoolDir,
  sessionHubEventsHttpUrl,
  toSessionHubWsUrl,
} from "./config.js";
import { normalizeHookPayload } from "./hook-normalizer.js";
import { spoolSessionKey } from "./spool.js";
import { TranscriptTailer } from "./transcript-tailer.js";

export interface HubCommandExecutionResult {
  ok: boolean;
  error?: string;
}

/** Why a runner with no executor refuses a command. The Hub shows this to the person who sent it. */
export const HUB_RUNNER_READ_ONLY_ERROR =
  "This runner is read-only: it reports the session but cannot send turns, answer permissions, or cancel.";

export const HUB_COMMAND_IDEMPOTENCY_KEY_INVALID_ERROR =
  "Invalid command idempotency key.";

export const HUB_COMMAND_IDEMPOTENCY_CONFLICT_ERROR =
  "Idempotency key was already used for a different command.";

export type HubCommandExecutor = (
  sessionId: string,
  command: HubCommandRecord,
) => Promise<HubCommandExecutionResult | void> | HubCommandExecutionResult | void;

export interface SessionHelloDetails {
  harness: string;
  projectName?: string;
  projectRoot?: string;
  gitBranch?: string;
  gitHead?: string;
  shadowRef?: string;
}

export interface SessionHubRunnerOptions {
  hubUrl: string;
  token: string;
  hostId: string;
  hostLabel: string;
  ownerId: string;
  spaceId: string;
  shadowRefs?: boolean;
  captureGitDiffOnStop?: boolean;
  socketPath?: string;
  spoolDir?: string;
  supportDirectory?: string;
  /** Executes Hub commands on this host. Without it the runner is read-only and says so in `runner.hello`. */
  onCommand?: HubCommandExecutor;
  /** The kinds `onCommand` handles. Defaults to every kind when `onCommand` is set. */
  commandKinds?: readonly HubCommandKind[];
  onError?: (error: Error, context?: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  flushIntervalMs?: number;
  heartbeatIntervalMs?: number;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  reconnectJitterRatio?: number;
  spoolPollIntervalMs?: number;
  httpFallback?: boolean;
  isGitIgnored?: (filePath: string, projectRoot?: string) => Promise<boolean>;
}

export interface SessionConnectionSnapshot {
  sessionId: string;
  connected: boolean;
  handshakeComplete: boolean;
  lastSeq: number;
  pendingCount: number;
  reconnectAttempts: number;
  lastPongAt: number | null;
}

export interface DeliverHookResult {
  delivered: "socket" | "spool" | "dropped";
  path: string;
}

const DEFAULT_FLUSH_INTERVAL_MS = 25;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_INITIAL_RECONNECT_MS = 250;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_SPOOL_POLL_MS = 2_000;
const MAX_ACKED_COMMANDS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function canonicalCommandFingerprint(command: Pick<HubCommandRecord, "kind" | "payload">): string {
  const payloadCopy: Record<string, unknown> = {};
  if (isRecord(command.payload)) {
    for (const [key, value] of Object.entries(command.payload)) {
      if (key === "idempotencyKey") continue;
      payloadCopy[key] = value;
    }
  }
  return canonicalJson({ kind: command.kind, payload: payloadCopy });
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

class SessionRunnerConnection {
  readonly sessionId: string;
  private details: SessionHelloDetails;
  private ws: WebSocket | null = null;
  private connected = false;
  private handshakeComplete = false;
  private stopped = false;
  private lastSeq = 0;
  private lastPongAt: number | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pendingEvents: HubEventInput[] = [];
  private pendingEventIds = new Set<string>();
  private inFlightEvents: HubEventInput[] | null = null;
  private inFlightOverWebSocket = false;
  /** Outcome per command id, so a redelivered command repeats its first answer. */
  private commandOutcomes = new Map<string, HubCommandExecutionResult>();
  private inFlightByCmdId = new Map<string, Promise<HubCommandExecutionResult>>();
  private inFlightByIdempotencyKey = new Map<
    string,
    { fingerprint: string; promise: Promise<HubCommandExecutionResult> }
  >();
  private idempotentOutcomes = new Map<
    string,
    { fingerprint: string; outcome: HubCommandExecutionResult }
  >();
  private readyResolvers: Array<() => void> = [];
  private drainResolvers: Array<() => void> = [];

  constructor(
    sessionId: string,
    details: SessionHelloDetails,
    private readonly runner: SessionHubRunner,
  ) {
    this.sessionId = sessionId;
    this.details = { ...details };
  }

  updateDetails(patch: Partial<SessionHelloDetails>): void {
    this.details = {
      ...this.details,
      ...(patch.harness ? { harness: patch.harness } : {}),
      ...(patch.projectName ? { projectName: patch.projectName } : {}),
      ...(patch.projectRoot ? { projectRoot: patch.projectRoot } : {}),
      ...(patch.gitBranch ? { gitBranch: patch.gitBranch } : {}),
      ...(patch.gitHead ? { gitHead: patch.gitHead } : {}),
      ...(patch.shadowRef ? { shadowRef: patch.shadowRef } : {}),
    };
  }

  snapshot(): SessionConnectionSnapshot {
    return {
      sessionId: this.sessionId,
      connected: this.connected,
      handshakeComplete: this.handshakeComplete,
      lastSeq: this.lastSeq,
      pendingCount: this.pendingEvents.length + (this.inFlightEvents?.length ?? 0),
      reconnectAttempts: this.reconnectAttempts,
      lastPongAt: this.lastPongAt,
    };
  }

  start(): void {
    if (this.stopped) return;
    if (this.ws || this.reconnectTimer) return;
    this.connect();
  }

  waitUntilReady(timeoutMs = 5_000): Promise<void> {
    if (this.handshakeComplete) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyResolvers.indexOf(onReady);
        if (idx >= 0) this.readyResolvers.splice(idx, 1);
        reject(new Error(`Timed out waiting for hub.hello on session ${this.sessionId}`));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.readyResolvers.push(onReady);
    });
  }

  waitUntilDrained(timeoutMs = 5_000): Promise<void> {
    if (this.pendingEvents.length === 0 && !this.inFlightEvents) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.drainResolvers.indexOf(onDrain);
        if (idx >= 0) this.drainResolvers.splice(idx, 1);
        reject(new Error(`Timed out waiting for events to drain on session ${this.sessionId}`));
      }, timeoutMs);
      const onDrain = () => {
        clearTimeout(timer);
        resolve();
      };
      this.drainResolvers.push(onDrain);
    });
  }

  enqueue(events: readonly HubEventInput[]): void {
    if (events.length === 0) return;
    let added = false;
    for (const event of events) {
      if (this.pendingEventIds.has(event.eventId)) continue;
      this.pendingEventIds.add(event.eventId);
      this.pendingEvents.push(event);
      added = true;
    }
    if (added) {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.stopped || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.runner.flushIntervalMs);
  }

  async flush(): Promise<void> {
    if (this.stopped) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingEvents.length === 0) {
      this.notifyDrainedIfEmpty();
      return;
    }
    if (this.inFlightEvents) return;

    if (this.ws && this.connected && this.handshakeComplete && this.ws.readyState === WebSocket.OPEN) {
      const batch = this.pendingEvents.splice(0, 100);
      this.inFlightEvents = batch;
      this.inFlightOverWebSocket = true;
      this.sendFrame({ type: "events.push", events: batch });
      return;
    }

    if (this.runner.httpFallback) {
      await this.flushViaHttp();
    }
  }

  async flushViaHttp(): Promise<boolean> {
    if (this.pendingEvents.length === 0 || this.inFlightEvents) return true;
    const batch = this.pendingEvents.splice(0, 100);
    this.inFlightEvents = batch;
    try {
      const url = sessionHubEventsHttpUrl(this.runner.hubUrl, this.sessionId);
      const response = await this.runner.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.runner.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ events: batch }),
      });
      if (!response.ok) {
        throw new Error(`HTTP event fallback failed with ${response.status}`);
      }
      const data = await response.json().catch(() => null) as { lastSeq?: unknown } | null;
      if (data && typeof data.lastSeq === "number" && data.lastSeq > this.lastSeq) {
        this.lastSeq = data.lastSeq;
      }
      for (const ev of batch) {
        this.pendingEventIds.delete(ev.eventId);
      }
      this.inFlightEvents = null;
      this.notifyDrainedIfEmpty();
      if (this.pendingEvents.length > 0) {
        this.scheduleFlush();
      }
      return true;
    } catch (error) {
      // Put batch back at the front so nothing is lost.
      this.pendingEvents.unshift(...batch);
      this.inFlightEvents = null;
      this.runner.reportError(
        error instanceof Error ? error : new Error(String(error)),
        `http-fallback:${this.sessionId}`,
      );
      return false;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const wsUrl = toSessionHubWsUrl(this.runner.hubUrl, this.sessionId);
    const socket = new WebSocket(wsUrl, {
      headers: {
        authorization: `Bearer ${this.runner.token}`,
      },
    });
    this.ws = socket;

    socket.on("open", () => {
      if (this.ws !== socket || this.stopped) {
        socket.close();
        return;
      }
      this.connected = true;
      this.handshakeComplete = false;
      const projectName = this.details.projectName
        ?? (this.details.projectRoot ? basename(this.details.projectRoot) : "workspace");
      const hello: HubRunnerHelloFrame = {
        type: "runner.hello",
        hostId: this.runner.hostId,
        hostLabel: this.runner.hostLabel,
        ownerId: this.runner.ownerId,
        spaceId: this.runner.spaceId,
        harness: this.details.harness,
        projectName,
        ...(this.details.projectRoot ? { projectRoot: this.details.projectRoot } : {}),
        ...(this.details.gitBranch ? { gitBranch: this.details.gitBranch } : {}),
        ...(this.details.gitHead ? { gitHead: this.details.gitHead } : {}),
        ...(this.details.shadowRef ? { shadowRef: this.details.shadowRef } : {}),
        commands: [...this.runner.commandKinds],
      };
      this.sendFrame(hello);
      this.startHeartbeat();
    });

    socket.on("message", (rawData) => {
      if (this.ws !== socket || this.stopped) return;
      const text = typeof rawData === "string"
        ? rawData
        : Buffer.isBuffer(rawData)
          ? rawData.toString("utf8")
          : Array.isArray(rawData)
            ? Buffer.concat(rawData).toString("utf8")
            : Buffer.from(rawData).toString("utf8");
      let frame: unknown;
      try {
        frame = JSON.parse(text);
      } catch {
        return;
      }
      if (!isRecord(frame) || typeof frame.type !== "string") return;
      void this.handleInboundFrame(frame as unknown as HubRunnerInboundFrame);
    });

    socket.on("error", (error) => {
      if (this.ws !== socket) return;
      this.runner.reportError(error instanceof Error ? error : new Error(String(error)), `ws:${this.sessionId}`);
    });

    socket.on("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.connected = false;
      this.handshakeComplete = false;
      this.stopHeartbeat();
      // Restore any unacknowledged in-flight events to the front of the queue.
      if (this.inFlightOverWebSocket && this.inFlightEvents) {
        this.pendingEvents.unshift(...this.inFlightEvents);
        this.inFlightEvents = null;
        this.inFlightOverWebSocket = false;
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  private async handleInboundFrame(frame: HubRunnerInboundFrame): Promise<void> {
    switch (frame.type) {
      case "hub.hello": {
        this.handshakeComplete = true;
        this.reconnectAttempts = 0;
        if (typeof frame.lastSeq === "number" && frame.lastSeq >= this.lastSeq) {
          this.lastSeq = frame.lastSeq;
        }
        const resolvers = this.readyResolvers.splice(0);
        for (const resolve of resolvers) resolve();

        if (Array.isArray(frame.pendingCommands)) {
          for (const cmd of frame.pendingCommands) {
            await this.dispatchCommand(cmd);
          }
        }
        if (this.pendingEvents.length > 0) {
          void this.flush();
        }
        break;
      }

      case "events.ack": {
        if (typeof frame.lastSeq === "number" && frame.lastSeq >= this.lastSeq) {
          this.lastSeq = frame.lastSeq;
        }
        if (this.inFlightOverWebSocket && this.inFlightEvents) {
          for (const ev of this.inFlightEvents) {
            this.pendingEventIds.delete(ev.eventId);
          }
          this.inFlightEvents = null;
          this.inFlightOverWebSocket = false;
        }
        if (this.pendingEvents.length > 0) {
          void this.flush();
        } else {
          this.notifyDrainedIfEmpty();
        }
        break;
      }

      case "cmd.dispatch": {
        if (frame.command) {
          await this.dispatchCommand(frame.command);
        }
        break;
      }

      case "pong": {
        this.lastPongAt = typeof frame.at === "number" ? frame.at : this.runner.now();
        break;
      }
    }
  }

  private async dispatchCommand(command: HubCommandRecord): Promise<void> {
    if (!command || typeof command.cmdId !== "string" || !command.cmdId) return;
    const settled = this.commandOutcomes.get(command.cmdId);
    if (settled) {
      this.sendCommandAck(command.cmdId, settled);
      return;
    }
    const existingInFlightCmd = this.inFlightByCmdId.get(command.cmdId);
    if (existingInFlightCmd) {
      const outcome = await existingInFlightCmd;
      this.sendCommandAck(command.cmdId, outcome);
      return;
    }

    const parsedKey = extractHubCommandIdempotencyKey(command);
    if (!parsedKey.valid) {
      const invalid: HubCommandExecutionResult = {
        ok: false,
        error: HUB_COMMAND_IDEMPOTENCY_KEY_INVALID_ERROR,
      };
      rememberBounded(this.commandOutcomes, command.cmdId, invalid, MAX_ACKED_COMMANDS);
      this.sendCommandAck(command.cmdId, invalid);
      return;
    }

    const executor = this.runner.onCommand;
    if (!executor) {
      const readOnly: HubCommandExecutionResult = { ok: false, error: HUB_RUNNER_READ_ONLY_ERROR };
      rememberBounded(this.commandOutcomes, command.cmdId, readOnly, MAX_ACKED_COMMANDS);
      this.sendCommandAck(command.cmdId, readOnly);
      return;
    }
    if (!this.runner.commandKinds.includes(command.kind)) {
      const unsupported: HubCommandExecutionResult = {
        ok: false,
        error: `This runner does not support ${command.kind}.`,
      };
      rememberBounded(this.commandOutcomes, command.cmdId, unsupported, MAX_ACKED_COMMANDS);
      this.sendCommandAck(command.cmdId, unsupported);
      return;
    }

    const idempotencyKey = parsedKey.key;
    const fingerprint = idempotencyKey ? canonicalCommandFingerprint(command) : "";

    if (idempotencyKey) {
      const settledIdem = this.idempotentOutcomes.get(idempotencyKey);
      if (settledIdem) {
        const outcome: HubCommandExecutionResult =
          settledIdem.fingerprint === fingerprint
            ? settledIdem.outcome
            : { ok: false, error: HUB_COMMAND_IDEMPOTENCY_CONFLICT_ERROR };
        rememberBounded(this.commandOutcomes, command.cmdId, outcome, MAX_ACKED_COMMANDS);
        this.sendCommandAck(command.cmdId, outcome);
        return;
      }

      const inFlightIdem = this.inFlightByIdempotencyKey.get(idempotencyKey);
      if (inFlightIdem) {
        if (inFlightIdem.fingerprint !== fingerprint) {
          const conflict: HubCommandExecutionResult = {
            ok: false,
            error: HUB_COMMAND_IDEMPOTENCY_CONFLICT_ERROR,
          };
          rememberBounded(this.commandOutcomes, command.cmdId, conflict, MAX_ACKED_COMMANDS);
          this.sendCommandAck(command.cmdId, conflict);
          return;
        }
        this.inFlightByCmdId.set(command.cmdId, inFlightIdem.promise);
        const outcome = await inFlightIdem.promise;
        this.inFlightByCmdId.delete(command.cmdId);
        rememberBounded(this.commandOutcomes, command.cmdId, outcome, MAX_ACKED_COMMANDS);
        this.sendCommandAck(command.cmdId, outcome);
        return;
      }
    }

    const execution = (async (): Promise<HubCommandExecutionResult> => {
      let ok = true;
      let errorMessage: string | undefined;
      try {
        const result = await executor(this.sessionId, command);
        if (result && typeof result.ok === "boolean") {
          ok = result.ok;
          errorMessage = result.error;
        }
      } catch (error) {
        ok = false;
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      const outcome: HubCommandExecutionResult = { ok, ...(errorMessage ? { error: errorMessage } : {}) };
      if (idempotencyKey && outcome.ok) {
        rememberBounded(
          this.idempotentOutcomes,
          idempotencyKey,
          { fingerprint, outcome },
          MAX_ACKED_COMMANDS,
        );
      }
      return outcome;
    })();

    this.inFlightByCmdId.set(command.cmdId, execution);
    if (idempotencyKey) {
      this.inFlightByIdempotencyKey.set(idempotencyKey, { fingerprint, promise: execution });
    }

    const outcome = await execution;
    this.inFlightByCmdId.delete(command.cmdId);
    if (idempotencyKey && this.inFlightByIdempotencyKey.get(idempotencyKey)?.promise === execution) {
      this.inFlightByIdempotencyKey.delete(idempotencyKey);
    }
    rememberBounded(this.commandOutcomes, command.cmdId, outcome, MAX_ACKED_COMMANDS);
    this.sendCommandAck(command.cmdId, outcome);
  }

  private sendCommandAck(cmdId: string, outcome: HubCommandExecutionResult): void {
    this.sendFrame({
      type: "cmd.ack",
      cmdId,
      ok: outcome.ok,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  }

  private sendFrame(frame: HubRunnerOutboundFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.runner.reportError(error instanceof Error ? error : new Error(String(error)), `ws-send:${this.sessionId}`);
      return false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.runner.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendFrame({ type: "ping", at: this.runner.now() });
      }
    }, this.runner.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const baseDelay = Math.min(
      this.runner.maxReconnectMs,
      this.runner.initialReconnectMs * (2 ** this.reconnectAttempts),
    );
    const jitter = this.runner.reconnectJitterRatio > 0
      ? Math.floor(baseDelay * this.runner.reconnectJitterRatio * Math.random())
      : 0;
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        this.connect();
      }
    }, baseDelay + jitter);
  }

  private notifyDrainedIfEmpty(): void {
    if (this.pendingEvents.length === 0 && !this.inFlightEvents) {
      const resolvers = this.drainResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.stopHeartbeat();
    const socket = this.ws;
    this.ws = null;
    this.connected = false;
    this.handshakeComplete = false;
    if (socket) {
      await new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          try { socket.terminate(); } catch { /* ignore */ }
          resolve();
        }, 500);
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          socket.close(1000, "runner_stopped");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }
}

export class SessionHubRunner {
  readonly hubUrl: string;
  readonly token: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly ownerId: string;
  readonly spaceId: string;
  readonly shadowRefs: boolean;
  readonly captureGitDiffOnStop: boolean;
  readonly socketPath: string;
  readonly spoolDir: string;
  readonly onCommand?: HubCommandExecutor;
  readonly commandKinds: readonly HubCommandKind[];
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly flushIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  readonly initialReconnectMs: number;
  readonly maxReconnectMs: number;
  readonly reconnectJitterRatio: number;
  readonly spoolPollIntervalMs: number;
  readonly httpFallback: boolean;

  private readonly onError?: (error: Error, context?: string) => void;
  private readonly connections = new Map<string, SessionRunnerConnection>();
  private readonly tailer = new TranscriptTailer();
  private readonly sidecar: ArtifactSidecar;
  private ingestServer: NetServer | null = null;
  private spoolPollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionHubRunnerOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.hostId = options.hostId;
    this.hostLabel = options.hostLabel;
    this.ownerId = options.ownerId;
    this.spaceId = options.spaceId;
    this.shadowRefs = options.shadowRefs === true;
    this.captureGitDiffOnStop = options.captureGitDiffOnStop ?? false;
    this.socketPath = options.socketPath
      ?? resolveSessionHubSocketPath({ supportDirectory: options.supportDirectory });
    this.spoolDir = options.spoolDir
      ?? resolveSessionHubSpoolDir({ supportDirectory: options.supportDirectory });
    this.onCommand = options.onCommand;
    this.commandKinds = options.onCommand ? [...(options.commandKinds ?? HUB_COMMAND_KINDS)] : [];
    this.onError = options.onError;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.initialReconnectMs = options.initialReconnectMs ?? DEFAULT_INITIAL_RECONNECT_MS;
    this.maxReconnectMs = options.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.reconnectJitterRatio = options.reconnectJitterRatio ?? 0.2;
    this.spoolPollIntervalMs = options.spoolPollIntervalMs ?? DEFAULT_SPOOL_POLL_MS;
    this.httpFallback = options.httpFallback ?? true;

    this.sidecar = new ArtifactSidecar({
      hubUrl: this.hubUrl,
      token: this.token,
      fetchImpl: this.fetchImpl,
      now: this.now,
      isGitIgnored: options.isGitIgnored,
    });
  }

  reportError(error: Error, context?: string): void {
    this.onError?.(error, context);
  }

  isListening(): boolean {
    return Boolean(this.ingestServer && this.ingestServer.listening);
  }

  ensureSession(sessionId: string, details: SessionHelloDetails): SessionRunnerConnection {
    let conn = this.connections.get(sessionId);
    if (!conn) {
      conn = new SessionRunnerConnection(sessionId, details, this);
      this.connections.set(sessionId, conn);
      conn.start();
    } else {
      conn.updateDetails(details);
      conn.start();
    }
    return conn;
  }

  enqueueEvents(sessionId: string, events: readonly HubEventInput[], details?: SessionHelloDetails): void {
    const conn = this.ensureSession(sessionId, details ?? { harness: "claude" });
    conn.enqueue(events);
  }

  getSessionSnapshot(sessionId: string): SessionConnectionSnapshot | null {
    return this.connections.get(sessionId)?.snapshot() ?? null;
  }

  listSessionSnapshots(): SessionConnectionSnapshot[] {
    return [...this.connections.values()].map((conn) => conn.snapshot());
  }

  async waitUntilReady(sessionId: string, timeoutMs = 5_000): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (!conn) throw new Error(`Unknown session: ${sessionId}`);
    await conn.waitUntilReady(timeoutMs);
  }

  async waitUntilDrained(sessionId: string, timeoutMs = 5_000): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (!conn) return;
    await conn.waitUntilDrained(timeoutMs);
  }

  async flushSession(sessionId: string): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (!conn) return;
    await conn.flush();
  }

  async flushSessionViaHttp(sessionId: string): Promise<boolean> {
    const conn = this.connections.get(sessionId);
    if (!conn) return true;
    return conn.flushViaHttp();
  }

  async ingestHookEnvelope(envelope: HubHookEnvelope): Promise<{
    sessionId: string | null;
    eventsEnqueued: number;
    artifactsReady: number;
  }> {
    const normalized = normalizeHookPayload(envelope, { now: this.now });
    if (!normalized.sessionId) {
      return { sessionId: null, eventsEnqueued: 0, artifactsReady: 0 };
    }

    const sessionId = normalized.sessionId;
    const allEvents: HubEventInput[] = [...normalized.events];
    const candidatePaths = new Set<string>(normalized.candidatePaths);

    if (normalized.transcriptPath) {
      try {
        const tailed = await this.tailer.tail(normalized.transcriptPath, {
          sessionId,
          harness: normalized.harness,
          projectRoot: normalized.projectRoot,
          now: this.now,
        });
        const normalizedHasTurnDone = normalized.events.some((ev) => ev.kind === "turn.done");
        for (const ev of tailed.events) {
          if (normalizedHasTurnDone && ev.kind === "turn.done") continue;
          allEvents.push(ev);
        }
        for (const p of tailed.candidatePaths) candidatePaths.add(p);
      } catch (error) {
        this.reportError(
          error instanceof Error ? error : new Error(String(error)),
          `transcript-tail:${sessionId}`,
        );
      }
    }

    let artifactsReady = 0;
    if (candidatePaths.size > 0) {
      try {
        const artifactResult = await this.sidecar.processPaths({
          sessionId,
          paths: [...candidatePaths],
          projectRoot: normalized.projectRoot,
          provenance: "hook",
        });
        allEvents.push(...artifactResult.events);
        artifactsReady += artifactResult.events.length;
      } catch (error) {
        this.reportError(
          error instanceof Error ? error : new Error(String(error)),
          `artifact-sidecar:${sessionId}`,
        );
      }
    }

    const isTurnDone = allEvents.some((ev) => ev.kind === "turn.done");
    if (isTurnDone && normalized.projectRoot) {
      if (this.captureGitDiffOnStop) {
        try {
          const diffResult = await this.sidecar.captureGitDiffArtifact({
            sessionId,
            projectRoot: normalized.projectRoot,
          });
          allEvents.push(...diffResult.events);
          artifactsReady += diffResult.events.filter((ev) => ev.kind === "artifact.ready").length;
        } catch (error) {
          this.reportError(
            error instanceof Error ? error : new Error(String(error)),
            `git-diff:${sessionId}`,
          );
        }
      }
      if (this.shadowRefs) {
        void pushSessionShadowRef({
          projectRoot: normalized.projectRoot,
          sessionId,
        }).catch(() => undefined);
      }
    }

    const conn = this.ensureSession(sessionId, {
      harness: normalized.harness,
      projectName: normalized.projectName,
      projectRoot: normalized.projectRoot,
    });

    if (allEvents.length > 0) {
      conn.enqueue(allEvents);
    }

    return {
      sessionId,
      eventsEnqueued: allEvents.length,
      artifactsReady,
    };
  }

  async start(options: { once?: boolean } = {}): Promise<string> {
    return this.startLocalIngestServer(options);
  }

  async startLocalIngestServer({ once = false }: { once?: boolean } = {}): Promise<string> {
    if (this.ingestServer) return this.socketPath;
    mkdirSync(dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) {
      if (!lstatSync(this.socketPath).isSocket()) {
        throw new Error(`Session Hub socket path is occupied by a non-socket file: ${this.socketPath}`);
      }
      if (await isLocalHubIngestSocketReady(this.socketPath)) {
        throw new Error(`Another Session Hub runner is already listening on ${this.socketPath}`);
      }
      await rm(this.socketPath, { force: true }).catch(() => undefined);
    }

    const server = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as HubHookEnvelope;
            if (isRecord(parsed) && isRecord(parsed.payload)) {
              void this.ingestHookEnvelope(parsed);
            }
          } catch {
            // Ignore malformed hook line.
          }
        }
      });
      socket.on("end", () => {
        const trimmed = buffer.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as HubHookEnvelope;
          if (isRecord(parsed) && isRecord(parsed.payload)) {
            void this.ingestHookEnvelope(parsed);
          }
        } catch {
          // Ignore malformed trailing hook line.
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    await chmod(this.socketPath, 0o600).catch(() => undefined);
    this.ingestServer = server;

    if (once) return this.socketPath;
    await this.drainSpool();
    if (this.spoolPollIntervalMs > 0) {
      this.spoolPollTimer = setInterval(() => {
        void this.drainSpool();
      }, this.spoolPollIntervalMs);
    }

    return this.socketPath;
  }

  async drainSpool({ waitForDelivery = false }: { waitForDelivery?: boolean } = {}): Promise<number> {
    if (!existsSync(this.spoolDir)) return 0;
    let files: string[];
    try {
      files = readdirSync(this.spoolDir).filter((name) =>
        name.endsWith(".ndjson") || /^\.(?:cold|draining)-.+\.ndjson\.gz$/u.test(name)).sort();
    } catch (error) {
      if (waitForDelivery) throw error;
      return 0;
    }

    let processed = 0;
    for (const file of files) {
      let fullPath = join(this.spoolDir, file);
      let content: string;
      try {
        const packed = file.endsWith(".gz");
        if (!lstatSync(fullPath).isFile()) continue;
        if (!file.startsWith(".draining-")) {
          // Claim the file so new hooks can spool separately while delivery is pending.
          const claimed = join(this.spoolDir, `.draining-${crypto.randomUUID()}.ndjson${packed ? ".gz" : ""}`);
          renameSync(fullPath, claimed);
          fullPath = claimed;
        }
        content = packed ? gunzipSync(readFileSync(fullPath)).toString("utf8") : readFileSync(fullPath, "utf8");
        if (!waitForDelivery) rmSync(fullPath, { force: true });
      } catch (error) {
        if (waitForDelivery) throw error;
        continue;
      }
      const sessions = new Set<string>();
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: HubHookEnvelope;
        try {
          parsed = JSON.parse(trimmed) as HubHookEnvelope;
        } catch {
          continue;
        }
        try {
          if (isRecord(parsed) && isRecord(parsed.payload)) {
            const { sessionId } = await this.ingestHookEnvelope(parsed);
            if (waitForDelivery && sessionId) sessions.add(sessionId);
            processed += 1;
          }
        } catch (error) {
          if (waitForDelivery) throw error;
        }
      }
      if (waitForDelivery) {
        await Promise.all([...sessions].map((sessionId) => this.waitUntilDrained(sessionId)));
        rmSync(fullPath, { force: true });
      }
    }
    return processed;
  }

  async closeSession(sessionId: string): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (!conn) return;
    this.connections.delete(sessionId);
    await conn.stop();
  }

  async stop(): Promise<void> {
    if (this.spoolPollTimer) {
      clearInterval(this.spoolPollTimer);
      this.spoolPollTimer = null;
    }
    if (this.ingestServer) {
      const server = this.ingestServer;
      this.ingestServer = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await rm(this.socketPath, { force: true }).catch(() => undefined);
    }
    const stops = [...this.connections.values()].map((conn) => conn.stop());
    this.connections.clear();
    await Promise.all(stops);
  }
}

export async function isLocalHubIngestSocketReady(
  socketPath: string,
  timeoutMs = 100,
): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ready);
    };
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function deliverHookToLocalRunner(
  envelope: HubHookEnvelope,
  options: {
    socketPath?: string;
    spoolDir?: string;
    supportDirectory?: string;
    connectTimeoutMs?: number;
  } = {},
): Promise<DeliverHookResult> {
  const socketPath = options.socketPath
    ?? resolveSessionHubSocketPath({ supportDirectory: options.supportDirectory });
  const spoolDir = options.spoolDir
    ?? resolveSessionHubSpoolDir({ supportDirectory: options.supportDirectory });
  const timeoutMs = options.connectTimeoutMs ?? 100;
  const line = `${JSON.stringify(envelope)}\n`;

  if (existsSync(socketPath)) {
    const delivered = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const socket = createConnection(socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        finish(false);
      }, timeoutMs);
      socket.once("error", () => {
        socket.destroy();
        finish(false);
      });
      socket.once("connect", () => {
        socket.end(line, () => {
          finish(true);
        });
      });
    });

    if (delivered) {
      return { delivered: "socket", path: socketPath };
    }
  }

  try {
    mkdirSync(spoolDir, { recursive: true });
    const sessionKey = spoolSessionKey(
      envelope.sessionId
        ?? (typeof envelope.payload.session_id === "string" ? envelope.payload.session_id : undefined)
        ?? (typeof envelope.payload["thread-id"] === "string" ? envelope.payload["thread-id"] : undefined)
        ?? "unknown",
    );
    const spoolFile = join(spoolDir, `${sessionKey}.ndjson`);
    appendFileSync(spoolFile, line, { encoding: "utf8", mode: 0o600 });
    return { delivered: "spool", path: spoolFile };
  } catch {
    return { delivered: "dropped", path: spoolDir };
  }
}

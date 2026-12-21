/**
 * Pluggable upstream session providers for OpenScout 0.11.0 telemetry mode.
 *
 * Replaces `.jsonl` transcript scraping with three clean, structured pipes:
 *  1. `AcpRegistrySessionProvider` — structured ACP JSON-RPC seats (T3 Code, kimi-acp, grok-acp, opencode-acp, ...)
 *  2. `OrcaSessionProvider` — Orca worktree/terminal hooks + live PTY scrollback via `in-place/line-tail.ts`
 *  3. `OtlpPassiveSessionProvider` — passive OpenTelemetry observations from `otlp/store.ts` (Codex, Claude Code, Gemini CLI)
 *
 * When multiple pipes observe the same session or workspace, `aggregateUpstreamSessions()`
 * deduplicates deterministically using the pipe precedence `ACP > PTY > OTLP`.
 */

import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";

import { existingAcpNativeSession } from "./acp-agent-invocation.js";
import {
  ACP_ADAPTER_DESCRIPTORS,
  type AcpAdapterType,
} from "./harness-adapter/runtime-descriptors.js";
import { openLineTail, type LineTail } from "./in-place/line-tail.js";
import {
  readOrcaAgents,
  readOrcaStatus,
  type OrcaAgent,
  type OrcaAgentState,
  type OrcaStatus,
} from "./in-place/orca.js";
import { nativeSessionIds, type OtlpObservation, type OtlpScalar } from "./otlp/sanitize.js";
import type { OtlpObservationStore } from "./otlp/store.js";

export type TelemetryPipe = "ACP" | "PTY" | "OTLP";
export type TelemetrySessionOrigin = "scout-burst" | "observed";
export type TelemetrySessionStatus =
  | "working"
  | "waiting"
  | "blocked"
  | "idle"
  | "done"
  | "error"
  | "unknown";

export interface TelemetrySessionHandoff {
  label: string;
  uri: string;
  app: string;
}

export interface TelemetrySessionRecord {
  id: string;
  agentId: string;
  agentName: string;
  harness: string;
  host: string;
  title: string;
  repo: string;
  cwd: string;
  branch: string;
  pipe: TelemetryPipe;
  origin: TelemetrySessionOrigin;
  provider: string;
  attribution: string;
  handoff?: TelemetrySessionHandoff;
  canSteer: boolean;
  status: TelemetrySessionStatus;
  pendingApprovals: number;
  toolCalls: number;
  toolErrors: number;
  tokensTotal: number;
  costUsd: number;
  startedAt: number;
  updatedAt: number;
}

export interface UpstreamSessionTailOptions {
  limit?: number;
  offset?: number;
}

export interface UpstreamSessionTailChunk {
  sessionId: string;
  pipe: TelemetryPipe;
  lines: string[];
  nextOffset: number;
  unfinished: boolean;
  sourcePath?: string;
}

export interface UpstreamSessionProvider {
  readonly id: string;
  readonly pipe: TelemetryPipe;
  readonly provider: string;
  readonly attribution: string;
  listSessions(): Promise<TelemetrySessionRecord[]> | TelemetrySessionRecord[];
  readTail?(
    sessionId: string,
    options?: UpstreamSessionTailOptions,
  ): Promise<UpstreamSessionTailChunk | null> | UpstreamSessionTailChunk | null;
}

/** Precedence order when the same session/workspace is observed by multiple pipes. */
export const TELEMETRY_PIPE_PRIORITY: Readonly<Record<TelemetryPipe, number>> = {
  ACP: 3,
  PTY: 2,
  OTLP: 1,
};

function normalizeHarnessName(raw: string | null | undefined): string {
  const value = raw?.trim().toLowerCase() ?? "";
  if (!value) return "unknown";
  if (value.includes("claude") || value.includes("anthropic")) return "claude";
  if (value.includes("codex") || value === "openai") return "codex";
  if (value.includes("gemini") || value === "google") return "gemini";
  if (value.includes("kimi")) return "kimi";
  if (value.includes("grok")) return "grok";
  if (value.includes("opencode")) return "opencode";
  if (value.includes("cursor")) return "cursor";
  if (value.includes("devin")) return "devin";
  if (value.includes("antigravity")) return "antigravity";
  if (value === "t3" || value === "t3-code" || value === "t3code") return "t3-code";
  return value;
}

function normalizeCwd(cwd: string | null | undefined): string {
  const trimmed = cwd?.trim() ?? "";
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "") || "/";
}

function repoNameFromCwd(cwd: string, fallback = ""): string {
  const normalized = normalizeCwd(cwd);
  if (!normalized || normalized === "/") return fallback;
  return basename(normalized) || fallback;
}

function truncateLine(text: string | null | undefined, maxChars = 120): string {
  const firstLine = (text ?? "").split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine) return "";
  return firstLine.length > maxChars ? `${firstLine.slice(0, maxChars - 1)}…` : firstLine;
}

/**
 * Resolve the current git branch for a repository or linked git worktree
 * directly from `.git/HEAD` (zero subprocess overhead).
 */
export async function readGitWorktreeBranch(cwd: string): Promise<string | null> {
  const normalized = normalizeCwd(cwd);
  if (!normalized) return null;
  const dotGitPath = resolve(normalized, ".git");
  try {
    const info = await stat(dotGitPath);
    let headPath: string;
    if (info.isDirectory()) {
      headPath = resolve(dotGitPath, "HEAD");
    } else if (info.isFile()) {
      const pointer = (await readFile(dotGitPath, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match?.[1]) return null;
      const rawGitDir = match[1].trim();
      const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(normalized, rawGitDir);
      headPath = resolve(gitDir, "HEAD");
    } else {
      return null;
    }

    const head = (await readFile(headPath, "utf8")).trim();
    const refPrefix = "ref: refs/heads/";
    if (head.startsWith(refPrefix)) {
      return head.slice(refPrefix.length).trim() || null;
    }
    if (head.startsWith("ref: ")) {
      return head.slice("ref: ".length).trim() || null;
    }
    if (/^[a-f0-9]{7,40}$/i.test(head)) {
      return head.slice(0, 7);
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. OrcaSessionProvider (PTY + Orca hooks)
// ---------------------------------------------------------------------------

export interface OrcaSessionProviderOptions {
  host?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** TTL for caching `listSessions()` results in milliseconds (default 5_000; set 0 to disable). */
  cacheTtlMs?: number;
  readAgents?: (env?: NodeJS.ProcessEnv) => Promise<OrcaAgent[]>;
  readStatus?: (env?: NodeJS.ProcessEnv) => Promise<OrcaStatus>;
  resolveBranch?: (cwd: string, worktreeId: string) => Promise<string | null> | string | null;
  resolveScrollbackPath?: (agent: OrcaAgent) => string | null;
  scrollbackPaths?: Readonly<Record<string, string>>;
  originForAgent?: (agent: OrcaAgent) => TelemetrySessionOrigin;
}

function mapOrcaState(state: OrcaAgentState): TelemetrySessionStatus {
  switch (state) {
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "waiting":
      return "waiting";
    case "done":
      return "done";
    default:
      return "unknown";
  }
}

export function buildOrcaHandoff(agent: Pick<OrcaAgent, "worktreeId" | "paneKey" | "worktreePath">): TelemetrySessionHandoff {
  const params = new URLSearchParams();
  params.set("pane", agent.paneKey);
  if (agent.worktreePath) {
    params.set("path", agent.worktreePath);
  }
  return {
    label: "Open in Orca",
    uri: `orca://worktree/${encodeURIComponent(agent.worktreeId)}?${params.toString()}`,
    app: "orca",
  };
}

function fallbackBranchFromWorktreeId(worktreeId: string): string {
  const trimmed = worktreeId.trim();
  if (!trimmed) return "";
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex >= 0 && slashIndex < trimmed.length - 1) {
    return trimmed.slice(slashIndex + 1);
  }
  return trimmed;
}

export class OrcaSessionProvider implements UpstreamSessionProvider {
  readonly id = "orca";
  readonly pipe: TelemetryPipe = "PTY";
  readonly provider = "Orca";
  readonly attribution = "Powered by Orca + PTY";

  private readonly host: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly readAgentsFn: (env?: NodeJS.ProcessEnv) => Promise<OrcaAgent[]>;
  private readonly readStatusFn: (env?: NodeJS.ProcessEnv) => Promise<OrcaStatus>;
  private readonly resolveBranchFn: (cwd: string, worktreeId: string) => Promise<string | null> | string | null;
  private readonly resolveScrollbackPathFn?: (agent: OrcaAgent) => string | null;
  private readonly scrollbackPaths: Readonly<Record<string, string>>;
  private readonly originForAgent?: (agent: OrcaAgent) => TelemetrySessionOrigin;

  private readonly firstSeenByPane = new Map<string, number>();
  private lastAgentsBySessionId = new Map<string, OrcaAgent>();
  private readonly lineTailsByPath = new Map<string, LineTail>();
  private cachedSessions: { expiresAt: number; records: TelemetrySessionRecord[] } | null = null;
  private inflight: Promise<TelemetrySessionRecord[]> | null = null;

  constructor(options: OrcaSessionProviderOptions = {}) {
    this.host = options.host ?? hostname();
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 5_000);
    this.readAgentsFn = options.readAgents ?? readOrcaAgents;
    this.readStatusFn = options.readStatus ?? readOrcaStatus;
    this.resolveBranchFn = options.resolveBranch ?? ((cwd) => readGitWorktreeBranch(cwd));
    this.resolveScrollbackPathFn = options.resolveScrollbackPath;
    this.scrollbackPaths = options.scrollbackPaths ?? {};
    this.originForAgent = options.originForAgent;
  }

  async status(): Promise<OrcaStatus> {
    return this.readStatusFn(this.env);
  }

  async listSessions(): Promise<TelemetrySessionRecord[]> {
    const nowMs = this.now();
    if (this.cacheTtlMs > 0 && this.cachedSessions && nowMs < this.cachedSessions.expiresAt) {
      return this.cachedSessions.records.map((record) => ({ ...record }));
    }

    if (this.inflight) {
      const records = await this.inflight;
      return records.map((record) => ({ ...record }));
    }

    const run = this.refreshSessions();
    this.inflight = run;
    try {
      const records = await run;
      return records.map((record) => ({ ...record }));
    } finally {
      if (this.inflight === run) {
        this.inflight = null;
      }
    }
  }

  private async refreshSessions(): Promise<TelemetrySessionRecord[]> {
    let agents: OrcaAgent[];
    try {
      agents = await this.readAgentsFn(this.env);
    } catch {
      return this.cachedSessions ? this.cachedSessions.records : [];
    }

    const timestamp = this.now();
    const records: TelemetrySessionRecord[] = [];
    const nextAgentsBySessionId = new Map<string, OrcaAgent>();

    for (const agent of agents) {
      const sessionId = `orca:${agent.paneKey}`;
      nextAgentsBySessionId.set(sessionId, agent);
      nextAgentsBySessionId.set(agent.paneKey, agent);

      const startedAt = this.firstSeenByPane.get(agent.paneKey) ?? timestamp;
      this.firstSeenByPane.set(agent.paneKey, startedAt);

      const cwd = normalizeCwd(agent.worktreePath);
      const repo = repoNameFromCwd(cwd, agent.worktreeId);
      const detectedBranch = cwd ? await this.resolveBranchFn(cwd, agent.worktreeId) : null;
      const branch = detectedBranch?.trim() || fallbackBranchFromWorktreeId(agent.worktreeId);
      const harness = normalizeHarnessName(agent.agentType);
      const title =
        truncateLine(agent.lastAssistantMessage)
        || (branch ? `${repo} (${branch})` : repo || agent.worktreeId);

      records.push({
        id: sessionId,
        agentId: `orca:${agent.worktreeId}:${agent.paneKey}`,
        agentName: `${harness} · ${repo || agent.worktreeId}`,
        harness,
        host: this.host,
        title,
        repo,
        cwd,
        branch,
        pipe: this.pipe,
        origin: this.originForAgent ? this.originForAgent(agent) : "observed",
        provider: this.provider,
        attribution: this.attribution,
        handoff: buildOrcaHandoff(agent),
        canSteer: false,
        status: mapOrcaState(agent.state),
        pendingApprovals: agent.state === "blocked" ? 1 : 0,
        toolCalls: 0,
        toolErrors: 0,
        tokensTotal: 0,
        costUsd: 0,
        startedAt,
        updatedAt: timestamp,
      });
    }

    this.lastAgentsBySessionId = nextAgentsBySessionId;

    if (this.cacheTtlMs > 0) {
      this.cachedSessions = {
        expiresAt: timestamp + this.cacheTtlMs,
        records,
      };
    }

    return records;
  }

  async readTail(
    sessionId: string,
    options: UpstreamSessionTailOptions = {},
  ): Promise<UpstreamSessionTailChunk | null> {
    const normalizedId = sessionId.trim();
    if (!normalizedId) return null;
    const rawPaneKey = normalizedId.startsWith("orca:") ? normalizedId.slice("orca:".length) : normalizedId;

    const agent = this.lastAgentsBySessionId.get(normalizedId) ?? this.lastAgentsBySessionId.get(rawPaneKey);
    const scrollbackPath =
      this.scrollbackPaths[normalizedId]
      ?? this.scrollbackPaths[rawPaneKey]
      ?? (agent ? this.resolveScrollbackPathFn?.(agent) ?? null : null);

    if (!scrollbackPath) return null;

    const explicitOffset = typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset >= 0
      ? Math.floor(options.offset)
      : undefined;

    let tail: LineTail;
    if (explicitOffset !== undefined) {
      tail = openLineTail(scrollbackPath, explicitOffset);
    } else {
      const existing = this.lineTailsByPath.get(scrollbackPath);
      if (existing) {
        tail = existing;
      } else {
        tail = openLineTail(scrollbackPath, 0, { onReplaced: () => {} });
        this.lineTailsByPath.set(scrollbackPath, tail);
      }
    }

    const lines: string[] = [];
    const ok = await tail.read((line) => {
      lines.push(line);
    });
    if (!ok) return null;

    const unfinished = tail.unfinished();
    let nextOffset = tail.size();
    if (explicitOffset !== undefined && unfinished) {
      const consumedBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
      nextOffset = explicitOffset + consumedBytes;
    }

    const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : undefined;
    const boundedLines = limit !== undefined ? lines.slice(-limit) : lines;

    return {
      sessionId: normalizedId.startsWith("orca:") ? normalizedId : `orca:${rawPaneKey}`,
      pipe: this.pipe,
      lines: boundedLines,
      nextOffset,
      unfinished,
      sourcePath: scrollbackPath,
    };
  }
}

// ---------------------------------------------------------------------------
// 2. AcpRegistrySessionProvider (T3 Code / kimi-acp / grok-acp / opencode-acp)
// ---------------------------------------------------------------------------

export interface AcpSeatState {
  id: string;
  poolKey?: string;
  nativeSessionId?: string;
  adapterType: AcpAdapterType | "t3-code" | string;
  agentId?: string;
  agentName?: string;
  harness?: string;
  host?: string;
  title?: string;
  repo?: string;
  cwd: string;
  branch?: string;
  origin?: TelemetrySessionOrigin;
  status?: TelemetrySessionStatus;
  pendingApprovals?: number;
  toolCalls?: number;
  toolErrors?: number;
  tokensTotal?: number;
  costUsd?: number;
  startedAt?: number;
  updatedAt?: number;
  handoff?: TelemetrySessionHandoff;
  recentEvents?: string[];
}

export type AcpNativeAttentionProbe = (
  poolKey: string,
) => Promise<{ observe: () => { state: "idle" | "active" | "unknown" | "gone"; sessionId?: string; steer: boolean } } | undefined>;

export interface AcpRegistrySessionProviderOptions {
  host?: string;
  now?: () => number;
  initialSeats?: readonly AcpSeatState[];
  listSeats?: () => Promise<readonly AcpSeatState[]> | readonly AcpSeatState[];
  probeNativeSession?: AcpNativeAttentionProbe;
  resolveBranch?: (cwd: string) => Promise<string | null> | string | null;
}

function mapAcpNativeState(state: "idle" | "active" | "unknown" | "gone"): TelemetrySessionStatus {
  switch (state) {
    case "active":
      return "working";
    case "idle":
      return "idle";
    case "gone":
      return "done";
    default:
      return "unknown";
  }
}

function harnessForAcpAdapter(adapterType: string, explicitHarness?: string): string {
  if (explicitHarness?.trim()) return normalizeHarnessName(explicitHarness);
  if (Object.hasOwn(ACP_ADAPTER_DESCRIPTORS, adapterType)) {
    return ACP_ADAPTER_DESCRIPTORS[adapterType as AcpAdapterType].harness;
  }
  return normalizeHarnessName(adapterType);
}

function defaultAcpHandoff(seat: AcpSeatState): TelemetrySessionHandoff | undefined {
  if (seat.handoff) return seat.handoff;
  const normalizedAdapter = seat.adapterType.trim().toLowerCase();
  if (normalizedAdapter === "t3-code" || normalizedAdapter === "t3") {
    const targetId = seat.nativeSessionId ?? seat.id;
    return {
      label: "Open in T3 Code",
      uri: `t3code://session/${encodeURIComponent(targetId)}`,
      app: "t3-code",
    };
  }
  return undefined;
}

export class AcpRegistrySessionProvider implements UpstreamSessionProvider {
  readonly id = "acp-registry";
  readonly pipe: TelemetryPipe = "ACP";
  readonly provider = "T3 Code / ACP";
  readonly attribution = "Powered by T3 Code / ACP";

  private readonly host: string;
  private readonly now: () => number;
  private readonly listSeatsFn?: () => Promise<readonly AcpSeatState[]> | readonly AcpSeatState[];
  private readonly probeNativeSessionFn: AcpNativeAttentionProbe;
  private readonly resolveBranchFn: (cwd: string) => Promise<string | null> | string | null;

  private readonly seats = new Map<string, AcpSeatState>();
  private readonly eventBuffers = new Map<string, string[]>();

  constructor(options: AcpRegistrySessionProviderOptions = {}) {
    this.host = options.host ?? hostname();
    this.now = options.now ?? Date.now;
    this.listSeatsFn = options.listSeats;
    this.probeNativeSessionFn = options.probeNativeSession ?? existingAcpNativeSession;
    this.resolveBranchFn = options.resolveBranch ?? readGitWorktreeBranch;
    for (const seat of options.initialSeats ?? []) {
      this.registerSeat(seat);
    }
  }

  registerSeat(seat: AcpSeatState): void {
    const copy: AcpSeatState = {
      ...seat,
      startedAt: seat.startedAt ?? this.now(),
      updatedAt: seat.updatedAt ?? this.now(),
    };
    this.seats.set(seat.id, copy);
    if (seat.recentEvents?.length) {
      this.eventBuffers.set(seat.id, [...seat.recentEvents]);
    }
  }

  updateSeat(id: string, patch: Partial<Omit<AcpSeatState, "id">>): boolean {
    const existing = this.seats.get(id);
    if (!existing) return false;
    this.seats.set(id, {
      ...existing,
      ...patch,
      id,
      updatedAt: patch.updatedAt ?? this.now(),
    });
    if (patch.recentEvents) {
      this.eventBuffers.set(id, [...patch.recentEvents]);
    }
    return true;
  }

  removeSeat(id: string): boolean {
    this.eventBuffers.delete(id);
    return this.seats.delete(id);
  }

  appendEvent(id: string, line: string): void {
    const bucket = this.eventBuffers.get(id) ?? [];
    bucket.push(line);
    if (bucket.length > 500) {
      bucket.splice(0, bucket.length - 500);
    }
    this.eventBuffers.set(id, bucket);
    const seat = this.seats.get(id);
    if (seat) {
      seat.updatedAt = this.now();
    }
  }

  async listSessions(): Promise<TelemetrySessionRecord[]> {
    const externalSeats = this.listSeatsFn ? await this.listSeatsFn() : [];
    const merged = new Map<string, AcpSeatState>();
    for (const seat of this.seats.values()) merged.set(seat.id, seat);
    for (const seat of externalSeats) {
      merged.set(seat.id, seat);
      if (seat.recentEvents?.length) {
        this.eventBuffers.set(seat.id, [...seat.recentEvents]);
      }
    }

    const timestamp = this.now();
    const records: TelemetrySessionRecord[] = [];

    for (const seat of merged.values()) {
      const cwd = normalizeCwd(seat.cwd);
      const repo = seat.repo?.trim() || repoNameFromCwd(cwd);
      const branch = seat.branch?.trim() || (cwd ? (await this.resolveBranchFn(cwd)) ?? "" : "");
      const harness = harnessForAcpAdapter(seat.adapterType, seat.harness);

      let status: TelemetrySessionStatus = seat.status ?? "idle";
      if (!seat.status && seat.poolKey) {
        const nativeAttention = await this.probeNativeSessionFn(seat.poolKey).catch(() => undefined);
        if (nativeAttention) {
          status = mapAcpNativeState(nativeAttention.observe().state);
        }
      }

      const adapterLabel = Object.hasOwn(ACP_ADAPTER_DESCRIPTORS, seat.adapterType)
        ? ACP_ADAPTER_DESCRIPTORS[seat.adapterType as AcpAdapterType].label
        : seat.adapterType;

      records.push({
        id: seat.id,
        agentId: seat.agentId ?? seat.id,
        agentName: seat.agentName ?? `${adapterLabel}${repo ? ` · ${repo}` : ""}`,
        harness,
        host: seat.host ?? this.host,
        title: seat.title?.trim() || (branch ? `${repo || seat.id} (${branch})` : repo || seat.id),
        repo,
        cwd,
        branch,
        pipe: this.pipe,
        origin: seat.origin ?? "scout-burst",
        provider: this.provider,
        attribution: this.attribution,
        ...(defaultAcpHandoff(seat) ? { handoff: defaultAcpHandoff(seat) } : {}),
        canSteer: true,
        status,
        pendingApprovals: Math.max(0, seat.pendingApprovals ?? 0),
        toolCalls: Math.max(0, seat.toolCalls ?? 0),
        toolErrors: Math.max(0, seat.toolErrors ?? 0),
        tokensTotal: Math.max(0, seat.tokensTotal ?? 0),
        costUsd: Math.max(0, seat.costUsd ?? 0),
        startedAt: seat.startedAt ?? timestamp,
        updatedAt: seat.updatedAt ?? timestamp,
      });
    }

    return records;
  }

  readTail(
    sessionId: string,
    options: UpstreamSessionTailOptions = {},
  ): UpstreamSessionTailChunk | null {
    const buffer = this.eventBuffers.get(sessionId);
    if (!buffer) return null;
    const offset = typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset >= 0
      ? Math.floor(options.offset)
      : 0;
    const slice = buffer.slice(offset);
    const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : undefined;
    const lines = limit !== undefined ? slice.slice(-limit) : slice;
    return {
      sessionId,
      pipe: this.pipe,
      lines,
      nextOffset: buffer.length,
      unfinished: false,
    };
  }
}

// ---------------------------------------------------------------------------
// 3. OtlpPassiveSessionProvider (OpenTelemetry observations -> external CLIs)
// ---------------------------------------------------------------------------

export interface OtlpSessionContextHint {
  cwd?: string;
  repo?: string;
  branch?: string;
  title?: string;
  harness?: string;
}

export interface OtlpObservationReader {
  recent(limit?: number): OtlpObservation[];
}

export interface OtlpPassiveSessionProviderOptions {
  store?: Pick<OtlpObservationStore, "recent"> | OtlpObservationReader;
  readObservations?: () => Promise<OtlpObservation[]> | OtlpObservation[];
  observationLimit?: number;
  activeWindowMs?: number;
  host?: string;
  now?: () => number;
  resolveContext?: (
    sessionId: string,
    observations: readonly OtlpObservation[],
  ) => Promise<OtlpSessionContextHint | null> | OtlpSessionContextHint | null;
}

function scalarString(record: Record<string, OtlpScalar>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function scalarNumber(value: OtlpScalar | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function detectOtlpHarness(observations: readonly OtlpObservation[]): string {
  for (const obs of observations) {
    const candidates = [
      obs.resource["service.name"],
      obs.scope.name,
      obs.attributes["gen_ai.provider.name"],
      obs.attributes["gen_ai.system"],
      obs.attributes["gen_ai.request.model"],
      obs.attributes["gen_ai.response.model"],
      obs.attributes.model,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const lower = candidate.toLowerCase();
      if (lower.includes("claude") || lower.includes("anthropic")) return "claude";
      if (lower.includes("codex") || lower.includes("openai") || lower.startsWith("gpt-") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) {
        return "codex";
      }
      if (lower.includes("gemini") || lower.includes("google")) return "gemini";
    }
  }
  const fallbackService = observations
    .map((obs) => obs.resource["service.name"])
    .find((v): v is string => typeof v === "string" && v.trim().length > 0);
  return normalizeHarnessName(fallbackService);
}

function buildOtlpHandoff(
  harness: string,
  nativeId: string,
  cwd: string,
): TelemetrySessionHandoff | undefined {
  if (harness === "codex") {
    return {
      label: "Open in Codex",
      uri: `codex://sessions/${encodeURIComponent(nativeId)}`,
      app: "codex",
    };
  }
  if (harness === "claude") {
    return {
      label: "Open in Claude",
      uri: `claude://sessions/${encodeURIComponent(nativeId)}`,
      app: "claude",
    };
  }
  if (harness === "gemini") {
    return {
      label: "Open in Gemini CLI",
      uri: cwd ? `file://${encodeURI(cwd)}` : `gemini://sessions/${encodeURIComponent(nativeId)}`,
      app: "gemini",
    };
  }
  return undefined;
}

function observationTokens(obs: OtlpObservation): number {
  const attr = obs.attributes;
  // Prefer canonical gen_ai.usage.* keys to avoid double counting aliases on one item.
  const canonicalKeys = [
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.cache_read.input_tokens",
    "gen_ai.usage.cache_creation.input_tokens",
    "gen_ai.usage.reasoning.output_tokens",
  ];
  let canonicalSum = 0;
  for (const key of canonicalKeys) {
    canonicalSum += Math.max(0, scalarNumber(attr[key]));
  }
  if (canonicalSum > 0) return canonicalSum;

  const altKeys = [
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "input_token_count",
    "output_token_count",
    "cached_token_count",
    "cache_write_token_count",
    "reasoning_token_count",
  ];
  let altSum = 0;
  for (const key of altKeys) {
    altSum += Math.max(0, scalarNumber(attr[key]));
  }
  if (altSum > 0) return altSum;

  if (obs.signal === "metrics") {
    const metricName = typeof obs.data.metricName === "string" ? obs.data.metricName.toLowerCase() : "";
    if (metricName.includes("token")) {
      return Math.max(
        0,
        scalarNumber(obs.data.asInt) || scalarNumber(obs.data.asDouble) || scalarNumber(obs.data.sum),
      );
    }
  }
  return 0;
}

function observationCostUsd(obs: OtlpObservation): number {
  if (obs.signal === "metrics") {
    const metricName = typeof obs.data.metricName === "string" ? obs.data.metricName.toLowerCase() : "";
    if (metricName.includes("cost")) {
      return Math.max(
        0,
        scalarNumber(obs.data.asDouble) || scalarNumber(obs.data.sum) || scalarNumber(obs.data.asInt),
      );
    }
  }
  return Math.max(0, scalarNumber(obs.attributes.cost_usd) || scalarNumber(obs.data.cost_usd));
}

function isErrorObservation(obs: OtlpObservation): boolean {
  if (typeof obs.attributes["error.type"] === "string" && obs.attributes["error.type"].length > 0) {
    return true;
  }
  if (obs.signal === "traces" && obs.data.statusCode === 2) {
    return true;
  }
  const httpStatus = obs.attributes["http.response.status_code"];
  if (typeof httpStatus === "number" && httpStatus >= 400) {
    return true;
  }
  const eventName = scalarString(obs.attributes, ["event.name"]) || scalarString(obs.data, ["eventName"]);
  if (eventName && /(error|fail)/i.test(eventName)) {
    return true;
  }
  return false;
}

function isToolObservation(obs: OtlpObservation): boolean {
  return Boolean(
    obs.attributes["gen_ai.tool.name"]
    || obs.attributes.tool_name
    || obs.attributes["gen_ai.tool.call.id"]
    || obs.attributes["gen_ai.operation.name"] === "execute_tool",
  );
}

export class OtlpPassiveSessionProvider implements UpstreamSessionProvider {
  readonly id = "otlp-passive";
  readonly pipe: TelemetryPipe = "OTLP";
  readonly provider = "OpenTelemetry";
  readonly attribution = "Powered by OpenTelemetry";

  private readonly store?: OtlpObservationReader;
  private readonly readObservationsFn?: () => Promise<OtlpObservation[]> | OtlpObservation[];
  private readonly observationLimit: number;
  private readonly activeWindowMs: number;
  private readonly host: string;
  private readonly now: () => number;
  private readonly resolveContextFn?: OtlpPassiveSessionProviderOptions["resolveContext"];

  constructor(options: OtlpPassiveSessionProviderOptions = {}) {
    this.store = options.store;
    this.readObservationsFn = options.readObservations;
    this.observationLimit = options.observationLimit ?? 500;
    this.activeWindowMs = options.activeWindowMs ?? 120_000;
    this.host = options.host ?? hostname();
    this.now = options.now ?? Date.now;
    this.resolveContextFn = options.resolveContext;
  }

  async listSessions(): Promise<TelemetrySessionRecord[]> {
    let observations: OtlpObservation[];
    try {
      if (this.readObservationsFn) {
        observations = await this.readObservationsFn();
      } else if (this.store) {
        observations = this.store.recent(this.observationLimit);
      } else {
        return [];
      }
    } catch {
      return [];
    }

    if (observations.length === 0) return [];

    // Group observations by native session id (falling back to resourceKey).
    const grouped = new Map<string, { nativeId: string; items: OtlpObservation[] }>();
    for (const obs of observations) {
      const ids = nativeSessionIds(obs);
      const nativeId = ids.values().next().value ?? obs.resourceKey;
      const bucket = grouped.get(nativeId);
      if (bucket) {
        bucket.items.push(obs);
      } else {
        grouped.set(nativeId, { nativeId, items: [obs] });
      }
    }

    const currentTime = this.now();
    const records: TelemetrySessionRecord[] = [];

    for (const { nativeId, items } of grouped.values()) {
      items.sort((a, b) => a.receivedAt - b.receivedAt);
      const startedAt = items[0]!.receivedAt;
      const updatedAt = items[items.length - 1]!.receivedAt;
      const latest = items[items.length - 1]!;

      const contextHint = this.resolveContextFn
        ? await this.resolveContextFn(nativeId, items)
        : null;

      const harness = normalizeHarnessName(contextHint?.harness) !== "unknown"
        ? normalizeHarnessName(contextHint?.harness)
        : detectOtlpHarness(items);

      let cwd = normalizeCwd(contextHint?.cwd);
      let repo = contextHint?.repo?.trim() ?? "";
      let branch = contextHint?.branch?.trim() ?? "";
      let model = "";

      const seenToolCallIds = new Set<string>();
      let toolCalls = 0;
      let toolErrors = 0;
      let tokensTotal = 0;
      let costUsd = 0;
      let pendingApprovals = 0;

      for (const obs of items) {
        if (!cwd) {
          cwd = normalizeCwd(
            scalarString(obs.resource, ["cwd", "workspace.path", "project.root"])
            || scalarString(obs.attributes, ["cwd", "workspace.path", "project.root"]),
          );
        }
        if (!branch) {
          branch =
            scalarString(obs.resource, ["git.branch", "branch"])
            || scalarString(obs.attributes, ["git.branch", "branch"]);
        }
        if (!model) {
          model = scalarString(obs.attributes, [
            "gen_ai.response.model",
            "gen_ai.request.model",
            "model",
          ]);
        }

        if (isToolObservation(obs)) {
          const callId = scalarString(obs.attributes, ["gen_ai.tool.call.id"]);
          if (callId) {
            if (!seenToolCallIds.has(callId)) {
              seenToolCallIds.add(callId);
              toolCalls += 1;
            }
          } else {
            toolCalls += 1;
          }
          if (isErrorObservation(obs)) {
            toolErrors += 1;
          }
        }

        const eventName = scalarString(obs.attributes, ["event.name"]) || scalarString(obs.data, ["eventName"]);
        if (eventName && /approval/i.test(eventName)) {
          pendingApprovals += 1;
        }

        tokensTotal += observationTokens(obs);
        costUsd += observationCostUsd(obs);
      }

      if (!repo) {
        repo = repoNameFromCwd(cwd);
      }

      const status: TelemetrySessionStatus = isErrorObservation(latest)
        ? "error"
        : currentTime - updatedAt <= this.activeWindowMs
          ? "working"
          : "idle";

      const displayHarness = harness === "claude"
        ? "Claude Code"
        : harness === "codex"
          ? "Codex"
          : harness === "gemini"
            ? "Gemini CLI"
            : harness;

      const title =
        contextHint?.title?.trim()
        || (repo ? `${displayHarness} · ${repo}` : model ? `${displayHarness} (${model})` : `${displayHarness} · ${nativeId.slice(0, 12)}`);

      const handoff = buildOtlpHandoff(harness, nativeId, cwd);

      records.push({
        id: `otlp:${nativeId}`,
        agentId: `otlp:${harness}:${nativeId}`,
        agentName: repo ? `${displayHarness} · ${repo}` : displayHarness,
        harness,
        host: this.host,
        title,
        repo,
        cwd,
        branch,
        pipe: this.pipe,
        origin: "observed",
        provider: this.provider,
        attribution: this.attribution,
        ...(handoff ? { handoff } : {}),
        canSteer: false,
        status,
        pendingApprovals,
        toolCalls,
        toolErrors,
        tokensTotal: Math.round(tokensTotal),
        costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
        startedAt,
        updatedAt,
      });
    }

    return records;
  }
}

// ---------------------------------------------------------------------------
// Factory & Cross-Pipe Aggregator / Deduplicator (ACP > PTY > OTLP)
// ---------------------------------------------------------------------------

export interface DefaultUpstreamProvidersOptions {
  host?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  acp?: AcpRegistrySessionProviderOptions;
  orca?: OrcaSessionProviderOptions;
  otlp?: OtlpPassiveSessionProviderOptions;
  include?: {
    acp?: boolean;
    orca?: boolean;
    otlp?: boolean;
  };
}

export function createDefaultUpstreamProviders(
  options: DefaultUpstreamProvidersOptions = {},
): UpstreamSessionProvider[] {
  const shared = {
    ...(options.host ? { host: options.host } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  const providers: UpstreamSessionProvider[] = [];

  if (options.include?.acp !== false) {
    providers.push(new AcpRegistrySessionProvider({ ...shared, ...options.acp }));
  }
  if (options.include?.orca !== false) {
    providers.push(
      new OrcaSessionProvider({
        ...shared,
        ...(options.env ? { env: options.env } : {}),
        ...options.orca,
      }),
    );
  }
  if (options.include?.otlp !== false) {
    providers.push(new OtlpPassiveSessionProvider({ ...shared, ...options.otlp }));
  }

  return providers;
}

export interface AggregateUpstreamSessionsOptions {
  /**
   * How sessions in the same `cwd` from different pipes are matched:
   * - `"same-harness"` (default): match when normalized harnesses match or either is `"unknown"`.
   * - `"any-harness"`: collapse any cross-pipe records sharing the exact same non-empty `cwd`.
   */
  cwdDedupeMode?: "same-harness" | "any-harness";
  /**
   * When a higher-priority pipe (`ACP` or `PTY`) supersedes a lower-priority
   * pipe (`OTLP`), backfill zero telemetry counters (`tokensTotal`, `costUsd`,
   * `toolCalls`, `toolErrors`) from the superseded record. Defaults to `true`.
   */
  mergeLowerPipeTelemetry?: boolean;
  /** Optional observer for provider failures (failed providers are skipped so others still resolve). */
  onProviderError?: (provider: UpstreamSessionProvider, error: unknown) => void;
}

function stripPipePrefix(id: string): string {
  return id.replace(/^(?:acp|orca|pty|otlp):/i, "");
}

function sessionsCollide(
  existing: TelemetrySessionRecord,
  candidate: TelemetrySessionRecord,
  cwdDedupeMode: "same-harness" | "any-harness",
): boolean {
  if (existing.id === candidate.id) return true;

  // Cross-pipe collision checks (never collapse two distinct sessions from the same pipe by cwd alone).
  if (existing.pipe === candidate.pipe) return false;

  const existingCoreId = stripPipePrefix(existing.id);
  const candidateCoreId = stripPipePrefix(candidate.id);
  if (existingCoreId && existingCoreId === candidateCoreId) return true;

  const existingCwd = normalizeCwd(existing.cwd);
  const candidateCwd = normalizeCwd(candidate.cwd);
  if (!existingCwd || !candidateCwd || existingCwd !== candidateCwd) {
    return false;
  }

  if (cwdDedupeMode === "any-harness") return true;

  const aHarness = normalizeHarnessName(existing.harness);
  const bHarness = normalizeHarnessName(candidate.harness);
  return aHarness === bHarness || aHarness === "unknown" || bHarness === "unknown";
}

function mergeTelemetry(
  winner: TelemetrySessionRecord,
  superseded: TelemetrySessionRecord,
): TelemetrySessionRecord {
  return {
    ...winner,
    branch: winner.branch || superseded.branch,
    toolCalls: winner.toolCalls > 0 ? winner.toolCalls : superseded.toolCalls,
    toolErrors: winner.toolErrors > 0 ? winner.toolErrors : superseded.toolErrors,
    tokensTotal: winner.tokensTotal > 0 ? winner.tokensTotal : superseded.tokensTotal,
    costUsd: winner.costUsd > 0 ? winner.costUsd : superseded.costUsd,
    startedAt: Math.min(winner.startedAt, superseded.startedAt),
    updatedAt: Math.max(winner.updatedAt, superseded.updatedAt),
  };
}

export async function aggregateUpstreamSessions(
  providers: readonly UpstreamSessionProvider[],
  options: AggregateUpstreamSessionsOptions = {},
): Promise<TelemetrySessionRecord[]> {
  const cwdDedupeMode = options.cwdDedupeMode ?? "same-harness";
  const mergeLowerPipeTelemetry = options.mergeLowerPipeTelemetry !== false;

  const settled = await Promise.allSettled(
    providers.map(async (provider) => ({
      provider,
      sessions: await provider.listSessions(),
    })),
  );

  const all: TelemetrySessionRecord[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const result = settled[i]!;
    if (result.status === "fulfilled") {
      all.push(...result.value.sessions);
    } else {
      options.onProviderError?.(providers[i]!, result.reason);
    }
  }

  // Process highest-priority pipes first so ACP > PTY > OTLP wins deterministically.
  all.sort((a, b) => {
    const pipeDiff = TELEMETRY_PIPE_PRIORITY[b.pipe] - TELEMETRY_PIPE_PRIORITY[a.pipe];
    if (pipeDiff !== 0) return pipeDiff;
    const timeDiff = b.updatedAt - a.updatedAt;
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });

  const deduplicated: TelemetrySessionRecord[] = [];
  for (const candidate of all) {
    const existingIndex = deduplicated.findIndex((existing) =>
      sessionsCollide(existing, candidate, cwdDedupeMode),
    );
    if (existingIndex === -1) {
      deduplicated.push(candidate);
      continue;
    }

    const existing = deduplicated[existingIndex]!;
    const existingPriority = TELEMETRY_PIPE_PRIORITY[existing.pipe];
    const candidatePriority = TELEMETRY_PIPE_PRIORITY[candidate.pipe];

    if (candidatePriority > existingPriority) {
      deduplicated[existingIndex] = mergeLowerPipeTelemetry
        ? mergeTelemetry(candidate, existing)
        : candidate;
    } else if (existingPriority > candidatePriority && mergeLowerPipeTelemetry) {
      deduplicated[existingIndex] = mergeTelemetry(existing, candidate);
    }
  }

  return deduplicated.sort((a, b) => {
    const timeDiff = b.updatedAt - a.updatedAt;
    if (timeDiff !== 0) return timeDiff;
    const pipeDiff = TELEMETRY_PIPE_PRIORITY[b.pipe] - TELEMETRY_PIPE_PRIORITY[a.pipe];
    if (pipeDiff !== 0) return pipeDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Adapts an `UpstreamSessionProvider` (Orca, T3/ACP, OTLP) into the
 * `TelemetrySessionProvider` hook accepted by `TelemetrySessionsService`.
 */
export function adaptUpstreamSessionProvider(
  provider: UpstreamSessionProvider,
): import("./telemetry-sessions-service.js").TelemetrySessionProvider {
  const pipe = provider.pipe.toLowerCase() as import("./telemetry-sessions-service.js").TelemetrySessionPipe;
  const toProviderSession = (
    record: TelemetrySessionRecord,
  ): import("./telemetry-sessions-service.js").TelemetryProviderSession => ({
    id: record.id,
    agentId: record.agentId,
    agentName: record.agentName,
    harness: record.harness,
    host: record.host,
    title: record.title,
    repo: record.repo || null,
    cwd: record.cwd || null,
    branch: record.branch || null,
    pipe: record.pipe.toLowerCase(),
    origin: record.origin,
    provider: record.provider,
    attribution: { label: record.attribution, provider: record.provider, pipe: record.pipe },
    handoff: record.handoff ? { ...record.handoff } : null,
    canSteer: record.canSteer,
    status: record.status,
    pendingApprovals: record.pendingApprovals,
    toolCalls: record.toolCalls,
    toolErrors: record.toolErrors,
    tokensTotal: record.tokensTotal,
    costUsd: record.costUsd,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  });

  return {
    name: provider.provider,
    pipe,
    async listSessions() {
      const records = await provider.listSessions();
      return records.map(toProviderSession);
    },
    async getSession(sessionId: string) {
      const records = await provider.listSessions();
      const match = records.find((record) => record.id === sessionId);
      return match ? toProviderSession(match) : null;
    },
    async tailSession(sessionId: string, options) {
      if (!provider.readTail) return null;
      const chunk = await provider.readTail(sessionId, { limit: options?.limit });
      if (!chunk) return null;
      if (chunk.pipe === "PTY") {
        return { ptyLines: chunk.lines };
      }
      return {
        events: chunk.lines.map((line, index) => ({
          id: `${provider.id}:${sessionId}:${chunk.nextOffset}:${index}`,
          timestamp: Date.now(),
          source: provider.id,
          kind: "acp_event",
          summary: line,
        })),
      };
    },
  };
}

import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { REPO_DIFF_READ_LIMITS, readCoreRepoDiff, type RepoDiffRead } from "./broker-repo-diff-read.js";
import { openLineTail } from "./in-place/line-tail.js";
import {
  DEFAULT_OTLP_PORT,
  isBrokerOtlpEnabled,
  otlpBaseUrl,
  resolveOtlpPort,
  type OtlpObservationStore,
  type OtlpObservedSessionSummary,
  type OtlpReceiverHandle,
  type OtlpStructuredEvent,
} from "./otlp/index.js";
import type { ScoutRepoDiffSnapshot } from "./repo-diff/index.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

const DEFAULT_SESSION_LIMIT = 100;
const MAX_SESSION_LIMIT = 500;
const DEFAULT_TAIL_LIMIT = 100;
const MAX_TAIL_LIMIT = 500;
const MAX_PTY_TAIL_BYTES = 256 * 1024;
const JSONL_PATH_PATTERN = /\.jsonl(?:\.gz)?$/i;

export type TelemetrySessionPipe =
  | "acp"
  | "pty"
  | "otlp"
  | "orca"
  | "t3"
  | "codex_app_server"
  | "claude_stream_json"
  | "tmux"
  | "relay"
  | "unknown"
  | (string & {});

export type TelemetryTailMode = "structured" | "pty";

export type TelemetryOtlpStatus = {
  enabled: boolean;
  endpoint: string;
  running: boolean;
  eventsObserved: number;
};

export type TelemetryDiffFileSummary = {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
};

export type TelemetryDiffSummary = {
  worktreePath: string;
  branch: string | null;
  filesChanged: number;
  additions: number;
  deletions: number;
  truncated: boolean;
  files: TelemetryDiffFileSummary[];
};

export type TelemetryApprovalRecord = {
  id: string;
  sessionId: string;
  agentId?: string;
  harness?: string;
  toolName?: string;
  summary?: string;
  status: string;
  createdAt?: number;
  source: "permission_service" | "native_permission" | "provider";
  metadata?: Record<string, unknown>;
};

export type TelemetryProofRecord = {
  id: string;
  kind: string;
  label: string;
  status?: string;
  timestamp?: number;
  source: string;
  metadata?: Record<string, unknown>;
};

export type TelemetryTailEvent = {
  id: string;
  timestamp: number;
  source: string;
  signal?: string;
  kind: string;
  summary?: string;
  model?: string;
  toolName?: string;
  isError?: boolean;
  durationMs?: number;
  tokens?: Record<string, number>;
  attributes?: Record<string, unknown>;
  data?: Record<string, unknown>;
};

export type TelemetryAgentView = {
  id: string;
  name: string;
  harness: string;
  host: string;
  pipe: string;
  provider: string;
  posture: string;
  activeSessions: number;
  pendingApprovals: number;
  tokensTotal: number;
  costUsd: number;
  lastActivityAt: number | null;
};

export type TelemetrySessionView = {
  id: string;
  agentId: string;
  agentName: string;
  harness: string;
  host: string;
  title: string;
  repo: string | null;
  cwd: string | null;
  branch: string | null;
  pipe: string;
  origin: string;
  provider: string;
  attribution: Record<string, unknown> | null;
  handoff: Record<string, unknown> | null;
  canSteer: boolean;
  status: string;
  pendingApprovals: number;
  toolCalls: number;
  toolErrors: number;
  tokensTotal: number;
  costUsd: number;
  diff: TelemetryDiffSummary | null;
  startedAt: number | null;
  updatedAt: number | null;
};

export type TelemetryProviderSession = {
  id: string;
  agentId?: string;
  agentName?: string;
  harness?: string;
  host?: string;
  title?: string;
  repo?: string | null;
  cwd?: string | null;
  branch?: string | null;
  pipe?: TelemetrySessionPipe;
  origin?: string;
  provider?: string;
  attribution?: Record<string, unknown> | null;
  handoff?: Record<string, unknown> | null;
  canSteer?: boolean;
  status?: string;
  pendingApprovals?: number;
  toolCalls?: number;
  toolErrors?: number;
  tokensTotal?: number;
  costUsd?: number;
  diff?: TelemetryDiffSummary | null;
  startedAt?: number | null;
  updatedAt?: number | null;
  ptyLogPath?: string | null;
  proofs?: TelemetryProofRecord[];
};

/**
 * Injection hook for upstream telemetry session providers (e.g. Orca, T3/ACP, OTLP).
 * Providers must never read `.jsonl` transcript or rollout files.
 */
export type TelemetrySessionProvider = {
  readonly name: string;
  readonly pipe?: TelemetrySessionPipe;
  listSessions(): Promise<readonly TelemetryProviderSession[]> | readonly TelemetryProviderSession[];
  getSession?(sessionId: string): Promise<TelemetryProviderSession | null | undefined> | TelemetryProviderSession | null | undefined;
  tailSession?(
    sessionId: string,
    options?: { mode?: TelemetryTailMode; limit?: number },
  ):
    | Promise<{ events?: readonly TelemetryTailEvent[]; ptyLines?: readonly string[] } | null | undefined>
    | { events?: readonly TelemetryTailEvent[]; ptyLines?: readonly string[] }
    | null
    | undefined;
  listApprovals?(sessionId: string): Promise<readonly TelemetryApprovalRecord[]> | readonly TelemetryApprovalRecord[];
  listProofs?(sessionId: string): Promise<readonly TelemetryProofRecord[]> | readonly TelemetryProofRecord[];
};

export type TelemetryAgentsResponse = {
  ok: true;
  mode: "telemetry";
  otlp: TelemetryOtlpStatus;
  agents: TelemetryAgentView[];
};

export type TelemetrySessionsResponse = {
  ok: true;
  sessions: TelemetrySessionView[];
};

export type TelemetrySessionDetailResponse = {
  ok: true;
  session: TelemetrySessionView;
  approvals: TelemetryApprovalRecord[];
  diff: TelemetryDiffSummary | null;
  proofs: TelemetryProofRecord[];
};

export type TelemetrySessionTailResponse = {
  ok: true;
  sessionId: string;
  pipe: string;
  mode: TelemetryTailMode;
  events: TelemetryTailEvent[];
  ptyLines: string[];
};

export type TelemetrySessionsServiceOptions = {
  nodeId: string;
  hostName?: string;
  env?: NodeJS.ProcessEnv;
  snapshot?: () => Partial<RuntimeSnapshot>;
  getOtlpReceiver?: () => OtlpReceiverHandle | undefined;
  otlpStore?: OtlpObservationStore;
  otlpEndpoint?: string;
  listApprovals?: () => readonly TelemetryApprovalRecord[];
  providers?: readonly TelemetrySessionProvider[];
  getProviders?: () => readonly TelemetrySessionProvider[];
  readRepoDiff?: RepoDiffRead | null;
};

type InternalSession = TelemetrySessionView & {
  ptyLogPath: string | null;
  proofs: TelemetryProofRecord[];
  otlpSummary?: OtlpObservedSessionSummary;
  providerRef?: TelemetrySessionProvider;
};

const PIPE_PRIORITY: Record<string, number> = {
  orca: 90,
  t3: 85,
  acp: 80,
  codex_app_server: 75,
  claude_stream_json: 70,
  pty: 60,
  tmux: 50,
  relay: 40,
  otlp: 20,
  unknown: 0,
};

function pipeRank(pipe: string): number {
  return PIPE_PRIORITY[pipe] ?? 30;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function mapEndpointTransportToPipe(transport: string | undefined): string {
  switch (transport) {
    case "codex_app_server": return "codex_app_server";
    case "claude_stream_json": return "claude_stream_json";
    case "acp": return "acp";
    case "tmux": return "tmux";
    case "pty": return "pty";
    case "orca": return "orca";
    case "t3": return "t3";
    case "relay": return "relay";
    default: return transport ? transport : "relay";
  }
}

function isSteerableTransport(transport: string | undefined, state: string | undefined): boolean {
  if (state === "offline" || state === "ended" || state === "closed") return false;
  return transport === "codex_app_server"
    || transport === "claude_stream_json"
    || transport === "pi_rpc"
    || transport === "acp"
    || transport === "tmux"
    || transport === "pty"
    || transport === "orca"
    || transport === "t3";
}

function isActiveStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized !== "offline"
    && normalized !== "ended"
    && normalized !== "closed"
    && normalized !== "completed"
    && normalized !== "failed"
    && normalized !== "cancelled";
}

function sanitizePtyLogPath(candidate: unknown): string | null {
  const path = asNonEmptyString(candidate);
  if (!path || !isAbsolute(path)) return null;
  // Hard telemetry-only guard: never read .jsonl or .jsonl.gz transcript/rollout files.
  if (JSONL_PATH_PATTERN.test(path)) return null;
  return path;
}

function findGitRoot(startDir: string): string | null {
  let current = resolve(startDir);
  for (let depth = 0; depth < 16; depth += 1) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

function summarizeRepoDiff(snapshot: ScoutRepoDiffSnapshot, worktreePath: string): TelemetryDiffSummary {
  const byPath = new Map<string, TelemetryDiffFileSummary>();
  let truncated = false;

  for (const layer of snapshot.layers ?? []) {
    if (layer.truncated) truncated = true;
    for (const file of layer.files ?? []) {
      const path = file.newPath ?? file.oldPath ?? "(unknown)";
      const existing = byPath.get(path);
      if (!existing) {
        byPath.set(path, {
          path,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          binary: file.binary,
        });
      } else {
        existing.additions = (existing.additions ?? 0) + (file.additions ?? 0);
        existing.deletions = (existing.deletions ?? 0) + (file.deletions ?? 0);
        existing.binary = existing.binary || file.binary;
      }
    }
  }

  const files = [...byPath.values()].slice(0, 50);
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }

  const snapshotBranch = asNonEmptyString(
    (snapshot as { branch?: unknown; scout?: { branch?: unknown } }).scout?.branch
      ?? (snapshot as { branch?: unknown }).branch,
  );
  return {
    worktreePath,
    branch: snapshotBranch ?? null,
    filesChanged: byPath.size,
    additions,
    deletions,
    truncated: truncated || Boolean(snapshot.coverage?.scanBudgetReached) || byPath.size > files.length,
    files,
  };
}

function otlpEventToTailEvent(event: OtlpStructuredEvent): TelemetryTailEvent {
  const kind = event.eventName
    ?? event.metricName
    ?? (event.toolName ? `tool:${event.toolName}` : event.signal);
  const summaryParts: string[] = [];
  if (event.eventName) summaryParts.push(event.eventName);
  else if (event.metricName) summaryParts.push(event.metricName);
  else summaryParts.push(event.signal);
  if (event.toolName) summaryParts.push(`tool=${event.toolName}`);
  if (event.model) summaryParts.push(`model=${event.model}`);
  if (event.errorType) summaryParts.push(`error=${event.errorType}`);
  if (event.durationMs !== undefined) summaryParts.push(`${Math.round(event.durationMs)}ms`);

  const tokens: Record<string, number> | undefined = event.tokens
    ? Object.fromEntries(
      Object.entries(event.tokens).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
    )
    : undefined;

  return {
    id: event.id,
    timestamp: event.timestamp,
    source: "otlp",
    signal: event.signal,
    kind,
    summary: summaryParts.join(" "),
    ...(event.model ? { model: event.model } : {}),
    ...(event.toolName ? { toolName: event.toolName } : {}),
    isError: event.isError,
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    ...(tokens && Object.keys(tokens).length > 0 ? { tokens } : {}),
    attributes: event.attributes,
    data: event.data,
  };
}

async function readBoundedPtyLines(ptyPath: string, limit: number): Promise<string[]> {
  if (JSONL_PATH_PATTERN.test(ptyPath)) return [];
  let fileSize: number;
  try {
    const info = await stat(ptyPath);
    if (!info.isFile()) return [];
    fileSize = info.size;
  } catch {
    return [];
  }
  if (fileSize === 0) return [];

  const startOffset = Math.max(0, fileSize - MAX_PTY_TAIL_BYTES);
  const tail = openLineTail(ptyPath, startOffset);
  const lines: string[] = [];
  const ok = await tail.read((line) => {
    lines.push(line);
  });
  if (!ok) return [];

  // Drop the leading partial line when seeking into the middle of a large PTY file.
  if (startOffset > 0 && lines.length > 0) {
    lines.shift();
  }
  return lines.slice(-limit);
}

function toPublicSession(session: InternalSession): TelemetrySessionView {
  return {
    id: session.id,
    agentId: session.agentId,
    agentName: session.agentName,
    harness: session.harness,
    host: session.host,
    title: session.title,
    repo: session.repo,
    cwd: session.cwd,
    branch: session.branch,
    pipe: session.pipe,
    origin: session.origin,
    provider: session.provider,
    attribution: session.attribution,
    handoff: session.handoff,
    canSteer: session.canSteer,
    status: session.status,
    pendingApprovals: session.pendingApprovals,
    toolCalls: session.toolCalls,
    toolErrors: session.toolErrors,
    tokensTotal: session.tokensTotal,
    costUsd: session.costUsd,
    diff: session.diff,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
  };
}

export class TelemetrySessionsService {
  private readonly nodeId: string;
  private readonly hostName: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly snapshot: () => Partial<RuntimeSnapshot>;
  private readonly getOtlpReceiver: () => OtlpReceiverHandle | undefined;
  private readonly otlpStore?: OtlpObservationStore;
  private readonly otlpEndpointOverride?: string;
  private readonly listApprovalsFn: () => readonly TelemetryApprovalRecord[];
  private readonly staticProviders: readonly TelemetrySessionProvider[];
  private readonly getProvidersFn?: () => readonly TelemetrySessionProvider[];
  private readonly readRepoDiff: RepoDiffRead | null;

  constructor(options: TelemetrySessionsServiceOptions) {
    this.nodeId = options.nodeId;
    this.hostName = options.hostName ?? options.nodeId;
    this.env = options.env ?? process.env;
    this.snapshot = options.snapshot ?? (() => ({}));
    this.getOtlpReceiver = options.getOtlpReceiver ?? (() => undefined);
    this.otlpStore = options.otlpStore;
    this.otlpEndpointOverride = options.otlpEndpoint;
    this.listApprovalsFn = options.listApprovals ?? (() => []);
    this.staticProviders = options.providers ?? [];
    this.getProvidersFn = options.getProviders;
    this.readRepoDiff = options.readRepoDiff === undefined ? readCoreRepoDiff : options.readRepoDiff;
  }

  private resolveOtlpStore(): OtlpObservationStore | undefined {
    return this.getOtlpReceiver()?.store ?? this.otlpStore;
  }

  private resolveProviders(): readonly TelemetrySessionProvider[] {
    const dynamic = this.getProvidersFn ? this.getProvidersFn() : [];
    if (dynamic.length === 0) return this.staticProviders;
    if (this.staticProviders.length === 0) return dynamic;
    return [...this.staticProviders, ...dynamic];
  }

  getOtlpStatus(): TelemetryOtlpStatus {
    const receiver = this.getOtlpReceiver();
    const enabled = isBrokerOtlpEnabled(this.env);
    let configuredPort = DEFAULT_OTLP_PORT;
    try {
      configuredPort = resolveOtlpPort(this.env.OPENSCOUT_OTLP_PORT);
    } catch {
      configuredPort = DEFAULT_OTLP_PORT;
    }
    const endpoint = receiver?.url ?? this.otlpEndpointOverride ?? otlpBaseUrl(configuredPort);

    if (receiver) {
      const status = receiver.status();
      const eventsObserved = (status.accepted.traces ?? 0)
        + (status.accepted.logs ?? 0)
        + (status.accepted.metrics ?? 0);
      return {
        enabled,
        endpoint,
        running: !status.closing,
        eventsObserved: Math.max(eventsObserved, status.store.rows),
      };
    }

    if (this.otlpStore) {
      return {
        enabled,
        endpoint,
        running: true,
        eventsObserved: this.otlpStore.status().rows,
      };
    }

    return {
      enabled,
      endpoint,
      running: false,
      eventsObserved: 0,
    };
  }

  private safeListApprovals(): TelemetryApprovalRecord[] {
    try {
      return [...this.listApprovalsFn()];
    } catch {
      return [];
    }
  }

  private async collectSessions(): Promise<Map<string, InternalSession>> {
    const byId = new Map<string, InternalSession>();
    const snap = this.snapshot() ?? {};
    const agentsMap = snap.agents ?? {};
    const endpointsMap = snap.endpoints ?? {};
    const nodesMap = snap.nodes ?? {};

    const resolveHost = (nodeId: string | undefined): string => {
      if (!nodeId) return this.hostName;
      const node = nodesMap[nodeId];
      return node?.name || node?.hostName || nodeId;
    };

    // 1. OTLP observed sessions (structured telemetry).
    const store = this.resolveOtlpStore();
    if (store) {
      try {
        for (const obs of store.listObservedSessions()) {
          const agentId = `otlp:${obs.harness}`;
          const agentName = obs.harness === "claude"
            ? "Claude Code"
            : obs.harness === "codex"
              ? "Codex"
              : obs.service;
          byId.set(obs.id, {
            id: obs.id,
            agentId,
            agentName,
            harness: obs.harness,
            host: this.hostName,
            title: obs.models[0] ? `${agentName} (${obs.models[0]})` : `${agentName} session`,
            repo: null,
            cwd: null,
            branch: null,
            pipe: "otlp",
            origin: "otlp",
            provider: "otlp",
            attribution: null,
            handoff: null,
            canSteer: false,
            status: "observed",
            pendingApprovals: 0,
            toolCalls: obs.toolCalls,
            toolErrors: obs.toolErrors,
            tokensTotal: obs.tokens.total,
            costUsd: obs.costUsd,
            diff: null,
            startedAt: obs.startedAt,
            updatedAt: obs.updatedAt,
            ptyLogPath: null,
            proofs: [],
            otlpSummary: obs,
          });
        }
      } catch {
        // Degrade cleanly if OTLP store is closed or unavailable.
      }
    }

    // 2. Broker in-memory endpoints (no .jsonl reads).
    for (const endpoint of Object.values(endpointsMap)) {
      if (!endpoint) continue;
      const sessionId = asNonEmptyString(endpoint.sessionId) ?? endpoint.id;
      const agent = agentsMap[endpoint.agentId];
      const meta = asRecord(endpoint.metadata);
      const cwd = asNonEmptyString(endpoint.cwd) ?? asNonEmptyString(endpoint.projectRoot) ?? null;
      const repo = asNonEmptyString(meta?.repo)
        ?? (endpoint.projectRoot ? basename(endpoint.projectRoot) : cwd ? basename(cwd) : null);
      const branch = asNonEmptyString(meta?.branch) ?? asNonEmptyString(meta?.gitBranch) ?? null;
      const pipe = asNonEmptyString(meta?.pipe) ?? mapEndpointTransportToPipe(endpoint.transport);
      const harness = asNonEmptyString(endpoint.harness) ?? asNonEmptyString(agent?.metadata?.harness) ?? "unknown";
      const agentName = asNonEmptyString(agent?.displayName)
        ?? asNonEmptyString(agent?.handle)
        ?? endpoint.agentId;
      const host = resolveHost(endpoint.nodeId);
      const status = asNonEmptyString(endpoint.state) ?? "idle";
      const ptyLogPath = sanitizePtyLogPath(meta?.ptyLogPath ?? meta?.ptyPath ?? meta?.terminalLogPath);
      const attribution = asRecord(meta?.attribution);
      const handoff = asRecord(meta?.handoff);
      const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : null;
      const updatedAt = typeof meta?.updatedAt === "number"
        ? meta.updatedAt
        : typeof meta?.lastHeartbeatAt === "number"
          ? meta.lastHeartbeatAt
          : null;

      const existing = byId.get(sessionId);
      if (existing) {
        existing.agentId = endpoint.agentId;
        existing.agentName = agentName;
        if (harness !== "unknown") existing.harness = harness;
        existing.host = host;
        if (asNonEmptyString(meta?.title)) existing.title = asNonEmptyString(meta?.title)!;
        if (repo) existing.repo = repo;
        if (cwd) existing.cwd = cwd;
        if (branch) existing.branch = branch;
        existing.pipe = pipe;
        existing.origin = asNonEmptyString(meta?.origin) ?? "broker";
        existing.provider = asNonEmptyString(meta?.provider) ?? "broker";
        if (attribution) existing.attribution = attribution;
        if (handoff) existing.handoff = handoff;
        existing.canSteer = isSteerableTransport(endpoint.transport, endpoint.state);
        existing.status = status;
        if (ptyLogPath) existing.ptyLogPath = ptyLogPath;
        if (startedAt !== null) {
          existing.startedAt = existing.startedAt !== null ? Math.min(existing.startedAt, startedAt) : startedAt;
        }
        if (updatedAt !== null) {
          existing.updatedAt = existing.updatedAt !== null ? Math.max(existing.updatedAt, updatedAt) : updatedAt;
        }
      } else {
        byId.set(sessionId, {
          id: sessionId,
          agentId: endpoint.agentId,
          agentName,
          harness,
          host,
          title: asNonEmptyString(meta?.title) ?? (repo ? `${agentName} — ${repo}` : agentName),
          repo,
          cwd,
          branch,
          pipe,
          origin: asNonEmptyString(meta?.origin) ?? "broker",
          provider: asNonEmptyString(meta?.provider) ?? "broker",
          attribution,
          handoff,
          canSteer: isSteerableTransport(endpoint.transport, endpoint.state),
          status,
          pendingApprovals: 0,
          toolCalls: 0,
          toolErrors: 0,
          tokensTotal: 0,
          costUsd: 0,
          diff: null,
          startedAt,
          updatedAt,
          ptyLogPath,
          proofs: [],
        });
      }
    }

    // 3. Injected upstream session providers (Orca, T3/ACP, OTLP, etc.).
    for (const provider of this.resolveProviders()) {
      let items: readonly TelemetryProviderSession[];
      try {
        items = await provider.listSessions();
      } catch {
        continue;
      }
      for (const item of items) {
        this.mergeProviderSession(byId, provider, item);
      }
    }

    // 4. Overlay pending approvals count onto matching sessions.
    const approvals = this.safeListApprovals();
    const approvalCounts = new Map<string, number>();
    for (const approval of approvals) {
      if (!approval.sessionId) continue;
      approvalCounts.set(approval.sessionId, (approvalCounts.get(approval.sessionId) ?? 0) + 1);
    }
    for (const session of byId.values()) {
      const fromBroker = approvalCounts.get(session.id) ?? 0;
      session.pendingApprovals = Math.max(session.pendingApprovals, fromBroker);
    }

    return byId;
  }

  private mergeProviderSession(
    byId: Map<string, InternalSession>,
    provider: TelemetrySessionProvider,
    item: TelemetryProviderSession,
  ): InternalSession {
    const existing = byId.get(item.id);
    const pipe = item.pipe ?? provider.pipe ?? existing?.pipe ?? "unknown";
    const providerName = item.provider ?? provider.name;
    const harness = item.harness ?? existing?.harness ?? "unknown";
    const agentId = item.agentId ?? existing?.agentId ?? `${providerName}:${harness}`;
    const agentName = item.agentName ?? existing?.agentName ?? agentId;
    const host = item.host ?? existing?.host ?? this.hostName;
    const cwd = item.cwd !== undefined ? item.cwd : (existing?.cwd ?? null);
    const repo = item.repo !== undefined
      ? item.repo
      : (existing?.repo ?? (cwd ? basename(cwd) : null));
    const branch = item.branch !== undefined ? item.branch : (existing?.branch ?? null);
    const ptyLogPath = sanitizePtyLogPath(item.ptyLogPath) ?? existing?.ptyLogPath ?? null;
    const proofs = [
      ...(existing?.proofs ?? []),
      ...(item.proofs ?? []),
    ];

    const startedAt = item.startedAt !== undefined && item.startedAt !== null
      ? (existing?.startedAt != null ? Math.min(existing.startedAt, item.startedAt) : item.startedAt)
      : (existing?.startedAt ?? null);
    const updatedAt = item.updatedAt !== undefined && item.updatedAt !== null
      ? (existing?.updatedAt != null ? Math.max(existing.updatedAt, item.updatedAt) : item.updatedAt)
      : (existing?.updatedAt ?? null);

    const merged: InternalSession = {
      id: item.id,
      agentId,
      agentName,
      harness,
      host,
      title: item.title ?? existing?.title ?? (repo ? `${agentName} — ${repo}` : agentName),
      repo,
      cwd,
      branch,
      pipe,
      origin: item.origin ?? existing?.origin ?? providerName,
      provider: providerName,
      attribution: item.attribution !== undefined ? item.attribution : (existing?.attribution ?? null),
      handoff: item.handoff !== undefined ? item.handoff : (existing?.handoff ?? null),
      canSteer: item.canSteer ?? existing?.canSteer ?? false,
      status: item.status ?? existing?.status ?? "active",
      pendingApprovals: Math.max(item.pendingApprovals ?? 0, existing?.pendingApprovals ?? 0),
      toolCalls: Math.max(item.toolCalls ?? 0, existing?.toolCalls ?? 0),
      toolErrors: Math.max(item.toolErrors ?? 0, existing?.toolErrors ?? 0),
      tokensTotal: Math.max(item.tokensTotal ?? 0, existing?.tokensTotal ?? 0),
      costUsd: roundUsd(Math.max(item.costUsd ?? 0, existing?.costUsd ?? 0)),
      diff: item.diff !== undefined ? item.diff : (existing?.diff ?? null),
      startedAt,
      updatedAt,
      ptyLogPath,
      proofs,
      otlpSummary: existing?.otlpSummary,
      providerRef: provider,
    };

    byId.set(item.id, merged);
    return merged;
  }

  async listAgents(): Promise<TelemetryAgentsResponse> {
    const sessionsById = await this.collectSessions();
    const sessions = [...sessionsById.values()];
    const snap = this.snapshot() ?? {};
    const nodesMap = snap.nodes ?? {};
    const approvals = this.safeListApprovals();

    type AgentAccumulator = {
      id: string;
      name: string;
      harness: string;
      host: string;
      pipe: string;
      provider: string;
      canSteer: boolean;
      activeSessions: number;
      observedSessions: number;
      pendingApprovals: number;
      tokensTotal: number;
      costUsd: number;
      lastActivityAt: number | null;
      sessionIds: Set<string>;
    };

    const agents = new Map<string, AgentAccumulator>();

    // Seed registered broker agents from in-memory snapshot.
    for (const agent of Object.values(snap.agents ?? {})) {
      if (!agent) continue;
      const meta = asRecord(agent.metadata);
      const nodeId = asNonEmptyString(agent.authorityNodeId) ?? this.nodeId;
      const node = nodesMap[nodeId];
      agents.set(agent.id, {
        id: agent.id,
        name: asNonEmptyString(agent.displayName) ?? asNonEmptyString(agent.handle) ?? agent.id,
        harness: asNonEmptyString(meta?.harness) ?? "unknown",
        host: node?.name || node?.hostName || this.hostName,
        pipe: "unknown",
        provider: "broker",
        canSteer: false,
        activeSessions: 0,
        observedSessions: 0,
        pendingApprovals: 0,
        tokensTotal: 0,
        costUsd: 0,
        lastActivityAt: null,
        sessionIds: new Set(),
      });
    }

    // Aggregate unified sessions into their agents.
    for (const session of sessions) {
      let acc = agents.get(session.agentId);
      if (!acc) {
        acc = {
          id: session.agentId,
          name: session.agentName,
          harness: session.harness,
          host: session.host,
          pipe: session.pipe,
          provider: session.provider,
          canSteer: session.canSteer,
          activeSessions: 0,
          observedSessions: 0,
          pendingApprovals: 0,
          tokensTotal: 0,
          costUsd: 0,
          lastActivityAt: null,
          sessionIds: new Set(),
        };
        agents.set(session.agentId, acc);
      }

      if (acc.harness === "unknown" && session.harness !== "unknown") acc.harness = session.harness;
      if (pipeRank(session.pipe) > pipeRank(acc.pipe)) {
        acc.pipe = session.pipe;
        acc.provider = session.provider;
      }
      if (session.canSteer) acc.canSteer = true;
      if (isActiveStatus(session.status)) acc.activeSessions += 1;
      if (session.otlpSummary || session.pipe === "otlp") acc.observedSessions += 1;
      acc.pendingApprovals += session.pendingApprovals;
      acc.tokensTotal += session.tokensTotal;
      acc.costUsd = roundUsd(acc.costUsd + session.costUsd);
      if (session.updatedAt !== null) {
        acc.lastActivityAt = acc.lastActivityAt === null
          ? session.updatedAt
          : Math.max(acc.lastActivityAt, session.updatedAt);
      }
      acc.sessionIds.add(session.id);
    }

    // Add any agent-attributed approvals not already counted via a session.
    for (const approval of approvals) {
      if (!approval.agentId) continue;
      const acc = agents.get(approval.agentId);
      if (acc && (!approval.sessionId || !acc.sessionIds.has(approval.sessionId))) {
        acc.pendingApprovals += 1;
      }
    }

    const result: TelemetryAgentView[] = [...agents.values()]
      .map((acc) => ({
        id: acc.id,
        name: acc.name,
        harness: acc.harness,
        host: acc.host,
        pipe: acc.pipe,
        provider: acc.provider,
        posture: acc.canSteer
          ? "steerable"
          : acc.activeSessions > 0
            ? "active"
            : acc.observedSessions > 0
              ? "observed"
              : "idle",
        activeSessions: acc.activeSessions,
        pendingApprovals: acc.pendingApprovals,
        tokensTotal: acc.tokensTotal,
        costUsd: acc.costUsd,
        lastActivityAt: acc.lastActivityAt,
      }))
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name));

    return {
      ok: true,
      mode: "telemetry",
      otlp: this.getOtlpStatus(),
      agents: result,
    };
  }

  async listSessions(filter: {
    agent?: string;
    pipe?: string;
    limit?: number;
  } = {}): Promise<TelemetrySessionsResponse> {
    const sessionsById = await this.collectSessions();
    const agentFilter = filter.agent?.trim().toLowerCase();
    const pipeFilter = filter.pipe?.trim().toLowerCase();
    const limit = Number.isFinite(filter.limit)
      ? Math.max(1, Math.min(MAX_SESSION_LIMIT, Math.floor(filter.limit!)))
      : DEFAULT_SESSION_LIMIT;

    let list = [...sessionsById.values()];
    if (agentFilter) {
      list = list.filter((s) =>
        s.agentId.toLowerCase() === agentFilter
        || s.agentName.toLowerCase() === agentFilter
        || s.harness.toLowerCase() === agentFilter,
      );
    }
    if (pipeFilter) {
      list = list.filter((s) => s.pipe.toLowerCase() === pipeFilter);
    }

    list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));

    return {
      ok: true,
      sessions: list.slice(0, limit).map(toPublicSession),
    };
  }

  private async resolveSessionById(sessionId: string): Promise<InternalSession | null> {
    const sessionsById = await this.collectSessions();
    const found = sessionsById.get(sessionId);
    if (found) return found;

    // Ask providers with explicit getSession() support if not in listSessions().
    for (const provider of this.resolveProviders()) {
      if (!provider.getSession) continue;
      try {
        const direct = await provider.getSession(sessionId);
        if (direct) {
          return this.mergeProviderSession(sessionsById, provider, direct);
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  private async safeReadSessionDiff(cwd: string | null): Promise<TelemetryDiffSummary | null> {
    if (!cwd || !isAbsolute(cwd) || !this.readRepoDiff) return null;
    try {
      const canonical = await realpath(cwd);
      const info = await stat(canonical);
      if (!info.isDirectory()) return null;
      if (!findGitRoot(canonical)) return null;

      const snapshot = await this.readRepoDiff({
        worktreePath: canonical,
        layers: ["unstaged", "staged"],
        limits: {
          ...REPO_DIFF_READ_LIMITS,
          maxPatchBytes: 64 * 1024,
          maxFiles: 50,
          maxHunksPerFile: 20,
          maxLinesPerHunk: 80,
          timeoutMs: 2_500,
          includeRawPatch: false,
          includeParsedHunks: false,
          includeBinaryPatch: false,
        },
      });
      return summarizeRepoDiff(snapshot, canonical);
    } catch {
      return null;
    }
  }

  async getSessionDetail(sessionId: string): Promise<TelemetrySessionDetailResponse | null> {
    const session = await this.resolveSessionById(sessionId);
    if (!session) return null;

    // Gather approvals from broker permission services + matching provider.
    const approvalMap = new Map<string, TelemetryApprovalRecord>();
    for (const approval of this.safeListApprovals()) {
      if (approval.sessionId === sessionId) {
        approvalMap.set(approval.id, approval);
      }
    }
    for (const provider of this.resolveProviders()) {
      if (!provider.listApprovals) continue;
      try {
        for (const approval of await provider.listApprovals(sessionId)) {
          approvalMap.set(approval.id, approval);
        }
      } catch {
        continue;
      }
    }
    const approvals = [...approvalMap.values()];
    session.pendingApprovals = Math.max(session.pendingApprovals, approvals.length);

    // Compute bounded git diff when cwd is a local git worktree.
    const diff = session.diff ?? await this.safeReadSessionDiff(session.cwd);
    if (diff) {
      session.diff = diff;
      if (!session.branch && diff.branch) session.branch = diff.branch;
    }

    // Gather proofs from provider + OTLP / diff evidence.
    const proofs: TelemetryProofRecord[] = [...session.proofs];
    for (const provider of this.resolveProviders()) {
      if (!provider.listProofs) continue;
      try {
        proofs.push(...await provider.listProofs(sessionId));
      } catch {
        continue;
      }
    }
    if (session.otlpSummary) {
      proofs.push({
        id: `otlp:${session.id}`,
        kind: "otlp_telemetry",
        label: `OTLP telemetry (${session.otlpSummary.eventCount} events)`,
        status: session.otlpSummary.errorSpans > 0 ? "warning" : "ok",
        timestamp: session.otlpSummary.updatedAt,
        source: "otlp",
        metadata: {
          service: session.otlpSummary.service,
          counts: session.otlpSummary.counts,
          models: session.otlpSummary.models,
        },
      });
    }
    if (diff) {
      proofs.push({
        id: `repo-diff:${session.id}`,
        kind: "worktree_diff",
        label: `Worktree diff (${diff.filesChanged} files, +${diff.additions}/-${diff.deletions})`,
        status: "ok",
        timestamp: Date.now(),
        source: "repo-diff",
        metadata: {
          worktreePath: diff.worktreePath,
          branch: diff.branch,
          truncated: diff.truncated,
        },
      });
    }

    return {
      ok: true,
      session: toPublicSession(session),
      approvals,
      diff,
      proofs,
    };
  }

  async tailSession(
    sessionId: string,
    options: { mode?: TelemetryTailMode; limit?: number } = {},
  ): Promise<TelemetrySessionTailResponse | null> {
    const session = await this.resolveSessionById(sessionId);
    if (!session) return null;

    const mode: TelemetryTailMode = options.mode ?? "structured";
    const limit = Number.isFinite(options.limit)
      ? Math.max(1, Math.min(MAX_TAIL_LIMIT, Math.floor(options.limit!)))
      : DEFAULT_TAIL_LIMIT;

    if (mode === "structured") {
      const events: TelemetryTailEvent[] = [];
      const store = this.resolveOtlpStore();
      if (store) {
        try {
          for (const event of store.querySessionEvents(sessionId, { limit })) {
            events.push(otlpEventToTailEvent(event));
          }
        } catch {
          // Ignore store read error and continue with providers.
        }
      }
      for (const provider of this.resolveProviders()) {
        if (!provider.tailSession) continue;
        try {
          const result = await provider.tailSession(sessionId, { mode: "structured", limit });
          if (result?.events?.length) events.push(...result.events);
        } catch {
          continue;
        }
      }
      events.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
      return {
        ok: true,
        sessionId: session.id,
        pipe: session.pipe,
        mode: "structured",
        events: events.slice(-limit),
        ptyLines: [],
      };
    }

    // PTY mode: backed by in-place/line-tail.ts (never reads .jsonl) + provider ptyLines.
    const ptyLines: string[] = [];
    if (session.ptyLogPath) {
      ptyLines.push(...await readBoundedPtyLines(session.ptyLogPath, limit));
    }
    for (const provider of this.resolveProviders()) {
      if (!provider.tailSession) continue;
      try {
        const result = await provider.tailSession(sessionId, { mode: "pty", limit });
        if (result?.ptyLines?.length) ptyLines.push(...result.ptyLines);
      } catch {
        continue;
      }
    }

    return {
      ok: true,
      sessionId: session.id,
      pipe: session.pipe,
      mode: "pty",
      events: [],
      ptyLines: ptyLines.slice(-limit),
    };
  }
}

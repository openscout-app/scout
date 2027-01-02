import type { AgentHarness } from "./actors.js";
import type { ExecutionMode } from "./agent-runs.js";
import type { MetadataMap, ScoutId } from "./common.js";
import type { ScoutPermissionProfile } from "./permission-policy.js";
import type { ScoutExecutionResolution } from "./runtime-execution.js";
import type { SandboxRequest } from "./sandbox.js";

export type InvocationAction =
  | "consult"
  | "execute"
  | "summarize"
  | "status"
  | "wake";

export type FlightState =
  | "queued"
  | "waking"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export type InvocationSessionPolicy =
  | "new"
  | "reuse"
  | "existing"
  | "fork"
  /** @deprecated use reuse */
  | "any";

/**
 * Where a newly created harness session should be discoverable.
 * `attached` (Codex only) runs the session on an already-running Codex
 * app-server (the daemon control socket) instead of a Scout-spawned one.
 */
export type SessionPlacement = "background" | "foreground" | "attached" | "sandboxed";

export type InvocationForkSourceKind =
  | "native_thread_clone"
  | "scout_state_snapshot";

export interface InvocationForkContextOptions {
  maxMessages?: number;
  maxBytes?: number;
  includeBrokerRecords?: boolean;
  includeObservedHarnessMaterial?: boolean;
}

export interface InvocationSessionLineage {
  parentSessionId?: ScoutId;
  parentHarnessThreadId?: string;
  forkSourceKind?: InvocationForkSourceKind;
  forkSourceId?: ScoutId | string;
  forkedAt?: number;
  metadata?: MetadataMap;
}

export interface InvocationExecutionPreference {
  harness?: AgentHarness;
  model?: string;
  reasoningEffort?: string;
  permissionProfile?: ScoutPermissionProfile;
  /**
   * Background sessions use Scout-managed harness state. Foreground sessions
   * use the operator's native harness state so the task is openable there.
   */
  placement?: SessionPlacement;
  /**
   * Controls whether work should enter fresh model context, opportunistically
   * reuse a warm compatible session, continue one exact session, or fork a new
   * execution session from prior state. The legacy "any" value is a
   * compatibility alias for "reuse"; exact continuation requires targetSessionId.
   */
  session?: InvocationSessionPolicy;
  targetSessionId?: ScoutId;
  forkFromStateId?: ScoutId;
  forkFromSessionId?: ScoutId;
  forkContext?: InvocationForkContextOptions;
  lineage?: InvocationSessionLineage;
  /**
   * Hard per-turn execution budget in milliseconds, honoured only by the ACP
   * wrappers (Grok, Kimi, OpenCode, Devin, Cursor). Tmux, Claude stream-JSON,
   * Codex app-server, and Pi RPC do not implement a turn budget. Distinct
   * from the requester's wait budget (`timeoutMs`): a caller willing to wait
   * 24 h does not license a 24 h turn. When set it takes precedence over the
   * OPENSCOUT_ACP_HARD_CEILING_MS default (typically to raise it); bounded to
   * 6 h at the command boundary and always clamped to the administrator
   * maximum OPENSCOUT_ACP_HARD_CEILING_MAX_MS (default 6 h).
   */
  turnBudgetMs?: number;
  /**
   * Explicit work vs. systematic workload classification.
   * - "work": ad-hoc, operator-driven work on personal accounts (never uses WAG).
   * - "workload": systematic/automated execution (hooks, schedules, CI, issue runners) belonging on API credentials + WAG.
   */
  executionMode?: ExecutionMode;
  /** Logical workload identifier (e.g. "issue-runner:default", "hook:pr-review"). Implies executionMode="workload". */
  workload?: string;
  /** Optional sandbox profile and requirement request resolved by the host runtime. */
  sandbox?: SandboxRequest;
}

/** Correlation only; neither origin nor trace creates a completion dependency. */
export interface AskOrigin {
  sessionAddress?: string;
  runningFlightId?: ScoutId;
  source: "verified" | "claimed" | "unknown";
}

/** Nonzero lowercase W3C trace and span identifiers. */
export interface AskTrace {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
}

export interface InvocationRequest {
  origin: AskOrigin;
  /** Absent only on asks recorded before trace context was introduced. */
  trace?: AskTrace;
  /** Input carrier only. The runtime consumes it at creation, never on replay. */
  traceparent?: string;
  /** Caller-supplied, requester-scoped idempotency key. */
  requestId?: string;
  id: ScoutId;
  requesterId: ScoutId;
  requesterNodeId: ScoutId;
  targetAgentId: ScoutId;
  targetNodeId?: ScoutId;
  action: InvocationAction;
  task: string;
  collaborationRecordId?: ScoutId;
  conversationId?: ScoutId;
  messageId?: ScoutId;
  context?: MetadataMap;
  execution?: InvocationExecutionPreference;
  executionResolution?: ScoutExecutionResolution;
  ensureAwake: boolean;
  stream: boolean;
  timeoutMs?: number;
  labels?: string[];
  createdAt: number;
  metadata?: MetadataMap;
}

/** A new flight cannot be planned without its creation-time trace. */
export interface TracedInvocationRequest extends InvocationRequest {
  trace: AskTrace;
}

export interface FlightRecord {
  id: ScoutId;
  invocationId: ScoutId;
  requesterId: ScoutId;
  targetAgentId: ScoutId;
  state: FlightState;
  summary?: string;
  output?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  labels?: string[];
  metadata?: MetadataMap;
  /**
   * Projection of `metadata.waitingOn`: what a waiting flight is blocked on.
   * Runtimes derive it with {@link projectFlightRecord}; writers set the
   * metadata key, never this field.
   */
  waitingOn?: FlightWaitingOn;
  /** Projection of the latest session in the session trace. */
  sessionId?: ScoutId;
}

export type FlightWaitingOnKind = "permission" | "question" | "review" | "auth";
export const FLIGHT_WAITING_ON_KINDS: readonly FlightWaitingOnKind[] = ["permission", "question", "review", "auth"];
export const FLIGHT_WAITING_ON_SUMMARY_MAX_LENGTH = 500;
const FLIGHT_WAITING_ON_URL_MAX_LENGTH = 2048;

/** What a reply says it is blocked on. */
export interface ReplyWaitingOn {
  kind: FlightWaitingOnKind;
  summary: string;
  /** The record that unblocks the work: a permission request, question, or task ref. */
  requestRef?: ScoutId;
  /** Optional safe sign-in or approval URL the orchestrator can hand to the operator. */
  actionUrl?: string;
}

/** What a waiting flight is blocked on. */
export interface FlightWaitingOn extends ReplyWaitingOn {
  since: number;
  /** The blocked reply that set it. Absent when the runtime set it itself. */
  replyMessageId?: ScoutId;
}

/** Parameter names, lowercased and without separators, whose value signs someone in. */
const CREDENTIAL_PARAM_RE = /^(?:.*(?:token|secret|password|passwd|apikey|signature|credentials?)|code|codeverifier|oobcode|otp|key|sig|jwt|assertion|idtokenhint|samlresponse|authorization)$/;

/** Reads the query and fragment as written and once decoded, so a credential inside a redirect counts. */
function carriesCredential(url: URL): boolean {
  const written = `${url.search}${url.hash}`;
  return [written, decodeURIComponent(written)].some((text) =>
    [...text.matchAll(/[?&#;]([^=?&#;]+)=([^?&#;]*)/g)].some(([, name, value]) => {
      const key = name!.toLowerCase().replace(/[^a-z0-9]/g, "");
      // `code=true` asks an authorize page to show its code; it is not one.
      return Boolean(value) && !(key === "code" && value === "true") && CREDENTIAL_PARAM_RE.test(key);
    }));
}

/**
 * A URL the operator can open to sign in or approve: https on any host, or
 * http on loopback. A URL that carries a password, token or authorization
 * code is refused whole, because a trimmed one would not work.
 */
export function safeActionUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > FLIGHT_WAITING_ON_URL_MAX_LENGTH) return undefined;
  try {
    const parsed = new URL(value.trim());
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return undefined;
    if (parsed.username || parsed.password || carriesCredential(parsed)) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function parseReplyWaitingOn(value: unknown): ReplyWaitingOn | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (!FLIGHT_WAITING_ON_KINDS.includes(v.kind as FlightWaitingOnKind)) return undefined;
  if (typeof v.summary !== "string" || !v.summary.trim() || v.summary.length > FLIGHT_WAITING_ON_SUMMARY_MAX_LENGTH) return undefined;
  if (v.requestRef !== undefined && (typeof v.requestRef !== "string" || !v.requestRef)) return undefined;
  const actionUrl = safeActionUrl(v.actionUrl);
  if (v.actionUrl !== undefined && !actionUrl) return undefined;
  return {
    kind: v.kind as FlightWaitingOnKind,
    summary: v.summary,
    ...(v.requestRef ? { requestRef: v.requestRef as string } : {}),
    ...(actionUrl ? { actionUrl } : {}),
  };
}

/** Reads `metadata.waitingOn`, the canonical store of a flight's blocker. */
export function flightWaitingOn(flight: Pick<FlightRecord, "metadata"> | null | undefined): FlightWaitingOn | undefined {
  const value = flight?.metadata?.waitingOn as Record<string, unknown> | undefined;
  const parsed = parseReplyWaitingOn(value);
  if (!parsed || typeof value?.since !== "number" || !Number.isFinite(value.since)) return undefined;
  const replyMessageId = typeof value.replyMessageId === "string" && value.replyMessageId ? value.replyMessageId : undefined;
  return { ...parsed, since: value.since, ...(replyMessageId ? { replyMessageId } : {}) };
}

/** A tool call that was refused while a flight ran, so whoever sent the work can see it. */
export interface FlightPermissionRefusal {
  tool: string;
  /** Plain words. Never names the rule that matched: the refused agent can read this. */
  reason: string;
  refusedBy: "operator" | "rule" | "scout";
  /** When it last happened. */
  at: number;
  /** How many calls of this tool were refused for this reason. */
  count: number;
}

/** Reads `metadata.permissionRefusals`, the refusals the runtime recorded on a flight. */
export function flightPermissionRefusals(flight: { metadata?: MetadataMap } | null | undefined): FlightPermissionRefusal[] {
  const value = flight?.metadata?.permissionRefusals;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): FlightPermissionRefusal[] => {
    const v = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    if (typeof v.tool !== "string" || !v.tool || typeof v.reason !== "string" || typeof v.at !== "number") return [];
    if (v.refusedBy !== "operator" && v.refusedBy !== "rule" && v.refusedBy !== "scout") return [];
    return [{ tool: v.tool, reason: v.reason, refusedBy: v.refusedBy, at: v.at,
      count: typeof v.count === "number" && v.count > 0 ? v.count : 1 }];
  });
}

/** The live permission request a waiting flight is held on, as the runtime recorded it. */
export interface FlightPermissionRequest {
  requestId: ScoutId;
  /** Changes with the prompt. A decision must name the version it answers. */
  version?: string;
  sessionId?: ScoutId;
  /** The scopes the harness offers. Absent on flights an older runtime wrote. */
  decisions?: string[];
  summary?: string;
  /** The prompt starts a sign-in the operator must finish. */
  auth: boolean;
  actionUrl?: string;
}

/**
 * Reads the `permission*` metadata the runtime writes while a harness prompt
 * holds the flight. It stays readable when a blocked reply names another
 * blocker in `waitingOn`.
 */
export function flightPermissionRequest(
  flight: { state: string; metadata?: MetadataMap } | null | undefined,
): FlightPermissionRequest | undefined {
  const metadata = flight?.metadata;
  const text = (key: string) => typeof metadata?.[key] === "string" && metadata[key] ? metadata[key] as string : undefined;
  const requestId = text("permissionRequestId");
  if (flight?.state !== "waiting" || !requestId) return undefined;
  const version = text("permissionVersion");
  const sessionId = text("permissionSessionId");
  const summary = text("permissionSummary");
  const waitingOn = flightWaitingOn(flight);
  const actionUrl = safeActionUrl(metadata?.permissionActionUrl);
  const decisions = Array.isArray(metadata?.permissionDecisions)
    ? metadata.permissionDecisions.filter((value): value is string => typeof value === "string")
    : undefined;
  return {
    requestId,
    ...(version ? { version } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(decisions?.length ? { decisions } : {}),
    ...(summary ? { summary } : {}),
    // Older runtimes said so only in `waitingOn`, which may instead name a sign-in the agent reported.
    auth: metadata?.permissionAuth === true || (waitingOn?.kind === "auth" && waitingOn.requestRef === requestId),
    ...(actionUrl ? { actionUrl } : {}),
  };
}

/**
 * Sets the typed `waitingOn` and `sessionId` fields from metadata. Only a
 * waiting flight carries `waitingOn`. Returns the same object when nothing
 * changes.
 */
export function projectFlightRecord(flight: FlightRecord): FlightRecord {
  const waitingOn = flight.state === "waiting" ? flightWaitingOn(flight) : undefined;
  const sessionId = flightSessionTrace(flight).at(-1)?.sessionId;
  if (JSON.stringify(flight.waitingOn) === JSON.stringify(waitingOn) && flight.sessionId === sessionId) return flight;
  const { waitingOn: _waitingOn, sessionId: _sessionId, ...rest } = flight;
  return { ...rest, ...(waitingOn ? { waitingOn } : {}), ...(sessionId ? { sessionId } : {}) };
}

export interface FlightBriefSummary {
  id: string;
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  state: string;
  startedAt: number | null;
  completedAt: number | null;
  labels: string[];
  waitingOnKind: string | null;
}

/**
 * Canonical compact flight projection shared by runtime `/v1/brief` and MCP
 * `query` so both surfaces derive `waitingOnKind` and `labels` identically.
 */
export function projectFlightBriefSummary(
  flight: Pick<FlightRecord, "id" | "invocationId" | "requesterId" | "targetAgentId"> & {
    state: string;
    startedAt?: number;
    completedAt?: number;
    labels?: readonly string[];
    waitingOn?: FlightRecord["waitingOn"];
    metadata?: Record<string, unknown>;
  },
): FlightBriefSummary {
  const projected = projectFlightRecord(flight as FlightRecord);
  const metadata = projected.metadata && typeof projected.metadata === "object"
    ? (projected.metadata as Record<string, unknown>)
    : undefined;
  const topLevelLabels = Array.isArray((projected as { labels?: unknown }).labels)
    ? ((projected as { labels?: unknown[] }).labels ?? [])
    : Array.isArray(flight.labels)
      ? flight.labels
      : [];
  const metaLabels = Array.isArray(metadata?.labels) ? metadata.labels : [];
  const rawLabels = topLevelLabels.length > 0 ? topLevelLabels : metaLabels;
  const labels = rawLabels.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  const waitingOnKind = typeof projected.waitingOn?.kind === "string"
    ? projected.waitingOn.kind
    : null;
  return {
    id: projected.id,
    invocationId: projected.invocationId,
    requesterId: projected.requesterId,
    targetAgentId: projected.targetAgentId,
    state: projected.state,
    startedAt: typeof projected.startedAt === "number" ? projected.startedAt : null,
    completedAt: typeof projected.completedAt === "number" ? projected.completedAt : null,
    labels,
    waitingOnKind,
  };
}

/**
 * One concrete harness session used while executing a flight. Flights are the
 * stable coordination handle; sessions are ephemeral execution resources and
 * may change when a dispatch is retried, resumed, or replaced.
 */
export interface FlightSessionTraceEntry {
  sessionId: ScoutId;
  endpointId?: ScoutId;
  nodeId?: ScoutId;
  harness?: AgentHarness;
  transport?: string;
  strategy?: string;
  placement?: SessionPlacement;
  executionResolution?: ScoutExecutionResolution;
  startedAt: number;
  lastAcknowledgedAt: number;
  endedAt?: number;
}

export interface FlightDispatchAcknowledgement {
  sessionId?: ScoutId | null;
  /**
   * Provisional session id replaced by `sessionId` for this same dispatch.
   * Absent for a real transition between two concrete provider sessions.
   */
  refinesSessionId?: ScoutId | null;
  endpointId?: ScoutId | null;
  nodeId?: ScoutId | null;
  harness?: AgentHarness | null;
  transport?: string | null;
  strategy?: string | null;
  placement?: SessionPlacement | null;
  executionResolution?: ScoutExecutionResolution | null;
  acknowledgedAt?: number | null;
}

function cleanTraceString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function cleanTraceTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function cleanTracePlacement(value: unknown): SessionPlacement | undefined {
  return value === "background" || value === "foreground" || value === "attached" ? value : undefined;
}

function parseFlightSessionTraceEntry(value: unknown): FlightSessionTraceEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const sessionId = cleanTraceString(record.sessionId);
  const startedAt = cleanTraceTimestamp(record.startedAt);
  const lastAcknowledgedAt = cleanTraceTimestamp(record.lastAcknowledgedAt) ?? startedAt;
  if (!sessionId || startedAt === undefined || lastAcknowledgedAt === undefined) return null;
  const harness = cleanTraceString(record.harness);
  const executionResolution = record.executionResolution
    && typeof record.executionResolution === "object"
    && !Array.isArray(record.executionResolution)
    ? record.executionResolution as ScoutExecutionResolution
    : undefined;
  return {
    sessionId,
    ...(cleanTraceString(record.endpointId) ? { endpointId: cleanTraceString(record.endpointId) } : {}),
    ...(cleanTraceString(record.nodeId) ? { nodeId: cleanTraceString(record.nodeId) } : {}),
    ...(harness ? { harness: harness as AgentHarness } : {}),
    ...(cleanTraceString(record.transport) ? { transport: cleanTraceString(record.transport) } : {}),
    ...(cleanTraceString(record.strategy) ? { strategy: cleanTraceString(record.strategy) } : {}),
    ...(cleanTracePlacement(record.placement) ? { placement: cleanTracePlacement(record.placement) } : {}),
    ...(executionResolution ? { executionResolution } : {}),
    startedAt,
    lastAcknowledgedAt,
    ...(cleanTraceTimestamp(record.endedAt) !== undefined
      ? { endedAt: cleanTraceTimestamp(record.endedAt) }
      : {}),
  };
}

function parseDispatchAcknowledgement(value: unknown): FlightDispatchAcknowledgement | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const sessionId = cleanTraceString(record.sessionId);
  const acknowledgedAt = cleanTraceTimestamp(record.acknowledgedAt);
  if (!sessionId || acknowledgedAt === undefined) return null;
  const harness = cleanTraceString(record.harness);
  const executionResolution = record.executionResolution
    && typeof record.executionResolution === "object"
    && !Array.isArray(record.executionResolution)
    ? record.executionResolution as ScoutExecutionResolution
    : null;
  return {
    sessionId,
    refinesSessionId: cleanTraceString(record.refinesSessionId) ?? null,
    endpointId: cleanTraceString(record.endpointId) ?? null,
    nodeId: cleanTraceString(record.nodeId) ?? null,
    harness: harness ? harness as AgentHarness : null,
    transport: cleanTraceString(record.transport) ?? null,
    strategy: cleanTraceString(record.strategy) ?? null,
    placement: cleanTracePlacement(record.placement) ?? null,
    executionResolution,
    acknowledgedAt,
  };
}

/**
 * Read a flight's ordered session history. Legacy records that only contain a
 * dispatch acknowledgement are projected as a one-session trace.
 */
export function flightSessionTrace(
  flightOrMetadata: Pick<FlightRecord, "metadata"> | MetadataMap | null | undefined,
): FlightSessionTraceEntry[] {
  const metadata = (
    flightOrMetadata && "metadata" in flightOrMetadata
      ? (flightOrMetadata as Pick<FlightRecord, "metadata">).metadata
      : flightOrMetadata
  ) as MetadataMap | null | undefined;
  const recorded = Array.isArray(metadata?.sessionTrace)
    ? metadata.sessionTrace
      .map(parseFlightSessionTraceEntry)
      .filter((entry): entry is FlightSessionTraceEntry => entry !== null)
    : [];
  if (recorded.length > 0) return recorded;

  const dispatchAck = parseDispatchAcknowledgement(metadata?.dispatchAck);
  if (!dispatchAck?.sessionId || dispatchAck.acknowledgedAt === null || dispatchAck.acknowledgedAt === undefined) {
    return [];
  }
  return [{
    sessionId: dispatchAck.sessionId,
    ...(dispatchAck.endpointId ? { endpointId: dispatchAck.endpointId } : {}),
    ...(dispatchAck.nodeId ? { nodeId: dispatchAck.nodeId } : {}),
    ...(dispatchAck.harness ? { harness: dispatchAck.harness } : {}),
    ...(dispatchAck.transport ? { transport: dispatchAck.transport } : {}),
    ...(dispatchAck.strategy ? { strategy: dispatchAck.strategy } : {}),
    ...(dispatchAck.placement ? { placement: dispatchAck.placement } : {}),
    ...(dispatchAck.executionResolution ? { executionResolution: dispatchAck.executionResolution } : {}),
    startedAt: dispatchAck.acknowledgedAt,
    lastAcknowledgedAt: dispatchAck.acknowledgedAt,
  }];
}

/** Append a dispatch acknowledgement without losing earlier session identity. */
export function recordFlightSessionDispatch(
  metadata: MetadataMap | null | undefined,
  acknowledgement: unknown,
): MetadataMap {
  const dispatchAck = parseDispatchAcknowledgement(acknowledgement);
  const nextMetadata: MetadataMap = { ...(metadata ?? {}), dispatchAck: acknowledgement };
  if (!dispatchAck?.sessionId || dispatchAck.acknowledgedAt === null || dispatchAck.acknowledgedAt === undefined) {
    return nextMetadata;
  }

  const trace = flightSessionTrace(metadata).map((entry) => ({ ...entry }));
  const previous = trace.at(-1);
  const refinesSameDispatch = Boolean(
    previous
    && dispatchAck.refinesSessionId
    && previous.sessionId === dispatchAck.refinesSessionId
    && previous.sessionId !== dispatchAck.sessionId
    && previous.endpointId
    && dispatchAck.endpointId
    && previous.endpointId === dispatchAck.endpointId
    && previous.startedAt === dispatchAck.acknowledgedAt,
  );
  if (
    previous
    && (previous.sessionId === dispatchAck.sessionId || refinesSameDispatch)
    && (previous.endpointId ?? null) === (dispatchAck.endpointId ?? null)
  ) {
    // A transport can acknowledge with Scout's provisional routing id, then
    // refine that same acknowledgement once the provider id is known. The
    // unchanged endpoint and timestamp prove this is identity promotion, not
    // a second harness session span.
    if (refinesSameDispatch) {
      previous.sessionId = dispatchAck.sessionId;
    }
    previous.lastAcknowledgedAt = Math.max(previous.lastAcknowledgedAt, dispatchAck.acknowledgedAt);
    previous.strategy = dispatchAck.strategy ?? previous.strategy;
    previous.placement = dispatchAck.placement ?? previous.placement;
    previous.harness = dispatchAck.harness ?? previous.harness;
    previous.transport = dispatchAck.transport ?? previous.transport;
    previous.nodeId = dispatchAck.nodeId ?? previous.nodeId;
    previous.executionResolution = dispatchAck.executionResolution ?? previous.executionResolution;
    delete previous.endedAt;
  } else {
    if (previous && previous.endedAt === undefined) {
      previous.endedAt = dispatchAck.acknowledgedAt;
    }
    trace.push({
      sessionId: dispatchAck.sessionId,
      ...(dispatchAck.endpointId ? { endpointId: dispatchAck.endpointId } : {}),
      ...(dispatchAck.nodeId ? { nodeId: dispatchAck.nodeId } : {}),
      ...(dispatchAck.harness ? { harness: dispatchAck.harness } : {}),
      ...(dispatchAck.transport ? { transport: dispatchAck.transport } : {}),
      ...(dispatchAck.strategy ? { strategy: dispatchAck.strategy } : {}),
      ...(dispatchAck.placement ? { placement: dispatchAck.placement } : {}),
      ...(dispatchAck.executionResolution ? { executionResolution: dispatchAck.executionResolution } : {}),
      startedAt: dispatchAck.acknowledgedAt,
      lastAcknowledgedAt: dispatchAck.acknowledgedAt,
    });
  }
  nextMetadata.sessionTrace = trace;
  return nextMetadata;
}

/**
 * Mutable execution status for an invocation. Every field is optional — a
 * freshly-created invocation has no flight or status yet.
 *
 * Note the dispatch job's scheduler state (attempts / leaseOwner /
 * leaseExpiresAt / lastError) is deliberately NOT part of this: it is a distinct
 * concern (worker-lease mechanics), stays its own journal-backed record, and is
 * surfaced separately rather than folded into the domain status.
 */
export interface InvocationStatus {
  /**
   * Durable secondary id of the invocation's flight. Retained as a stable alias
   * so projected run ids (`run:flight:<flightId>`) and follow links survive the
   * flight→invocation storage merge.
   */
  flightId?: ScoutId;
  state?: FlightState;
  summary?: string;
  output?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
}

/**
 * The merged invocation record: the immutable request ({@link InvocationRequest})
 * plus its mutable execution status ({@link InvocationStatus}). This is the
 * single source of truth, from which the flight / work-item / agent-run views are
 * projected. The standalone {@link FlightRecord} remains a compatibility shape
 * over the same status subset.
 */
export type Invocation = InvocationRequest & InvocationStatus;

export function normalizeInvocationSessionPolicy(
  policy: InvocationSessionPolicy | string | null | undefined,
): InvocationSessionPolicy | undefined {
  switch (policy) {
    case "new":
    case "reuse":
    case "existing":
    case "fork":
    case "any":
      return policy;
    default:
      return undefined;
  }
}

export function effectiveInvocationSessionPolicy(
  execution: Pick<
    InvocationExecutionPreference,
    "session" | "targetSessionId" | "forkFromStateId" | "forkFromSessionId"
  > | null | undefined,
): Exclude<InvocationSessionPolicy, "any"> {
  if (!execution) return "new";
  if (execution.forkFromStateId || execution.forkFromSessionId || execution.session === "fork") {
    return "fork";
  }
  if (execution.targetSessionId || execution.session === "existing") {
    return "existing";
  }
  if (execution.session === "reuse" || execution.session === "any") {
    return "reuse";
  }
  return "new";
}

export function validateInvocationExecutionPreference(
  execution: InvocationExecutionPreference | null | undefined,
): string[] {
  if (!execution) return [];

  const errors: string[] = [];
  const policy = effectiveInvocationSessionPolicy(execution);

  if (policy === "existing" && !execution.targetSessionId) {
    errors.push("session existing requires targetSessionId");
  }
  if (policy === "fork" && !execution.forkFromStateId && !execution.forkFromSessionId) {
    errors.push("session fork requires forkFromStateId or forkFromSessionId");
  }
  if (execution.session === "new" && execution.targetSessionId) {
    errors.push("session new cannot target an existing session");
  }
  if (execution.session === "new" && (execution.forkFromStateId || execution.forkFromSessionId)) {
    errors.push("session new cannot include fork source ids");
  }

  return errors;
}

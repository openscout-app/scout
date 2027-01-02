import { flightSessionTrace, type FlightRecord, type InvocationRequest, type QuestionRecord, type ScoutAttribution } from "@openscout/protocol";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import { brokerAttributionFromMetadata } from "./broker-attribution.js";
import { summarizePermissionBlocker, type PermissionWaitDetail } from "./broker-blocked-reply.js";
import type { ManagedPermissionPrompt, PermissionDecision } from "./managed-permission.js";
import { continuationAllowsRisk } from "./continuation/decide.js";
import type { JevPermissionClassification } from "./continuation/jev-permission-classifier.js";
import { redactPromptText } from "./permission-sign-in.js";
import { PERMISSION_SUPERVISOR_ACTOR_ID, permissionHold, type PermissionHeldBy, type PermissionSupervisorVerdict } from "./permission-supervisor.js";

/** The surface that answered a permission request: the phone, the Mac Companion, the web app, the CLI, the watcher, or a deputized orchestrator. */
export const PERMISSION_ANSWER_VIAS = ["ios", "mac-companion", "web", "cli", "watcher", "deputy"] as const;
export type PermissionAnswerVia = typeof PERMISSION_ANSWER_VIAS[number];

export function permissionAnswerVia(value: unknown): PermissionAnswerVia | undefined {
  return typeof value === "string"
    && (PERMISSION_ANSWER_VIAS as readonly string[]).includes(value)
    && value !== "watcher"
    && value !== "deputy"
    ? value as PermissionAnswerVia : undefined;
}

export type DeputyPermissionDecision = {
  decision: "once" | "deny";
  reason?: string;
};

export type DeputyConsultationInput = {
  invocation: InvocationRequest;
  record: QuestionRecord;
  prompt: ManagedPermissionPrompt;
  deputyId: string;
  signal: AbortSignal;
  timeoutMs: number;
  verdict: PermissionSupervisorVerdict;
};

const DEFAULT_DEPUTY_TIMEOUT_MS = 90_000;
const DEPUTY_BLOCKED_REASON_RE = /writes Scout's permission rules|writes agent config|watcher error|question|plan|feedback|requires operator approval/i;

export function extractSwarmDeputyId(
  invocation: InvocationRequest,
  operatorId: string,
): string | undefined {
  const meta = invocation.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const record = meta as Record<string, unknown>;
  const explicit = typeof record.swarmDeputyId === "string" && record.swarmDeputyId.trim()
    ? record.swarmDeputyId.trim()
    : typeof record.deputyAgentId === "string" && record.deputyAgentId.trim()
      ? record.deputyAgentId.trim()
      : record.swarmAuthority === "deputized" && typeof record.leadAgentId === "string" && record.leadAgentId.trim()
        ? record.leadAgentId.trim()
        : undefined;
  if (!explicit || explicit === operatorId || explicit === invocation.targetAgentId) {
    return undefined;
  }
  return explicit;
}

/**
 * Tier 2 red-line guard: a deputized orchestrator may never approve secrets,
 * destructive commands, explicit operator ask/deny rules (such as hosted CI
 * triggers), download-execute signals, policy/agent-config writes, interactive
 * user questions/plans, or ambiguous calls without a concrete supervisor verdict.
 */
export function isDeputyEligiblePermission(
  prompt: ManagedPermissionPrompt,
  verdict: PermissionSupervisorVerdict | null | undefined,
): verdict is PermissionSupervisorVerdict {
  if (verdict?.act !== "notify" || prompt.supervisorVerdict === null) return false;
  if (!prompt.decisions.includes("once")) return false;
  if (verdict.risk === "secrets" || verdict.risk === "destructive") return false;
  if (verdict.list === "ask" || verdict.list === "deny") return false;
  if (verdict.signal === "download-execute") return false;
  if (verdict.grant === "error") return false;
  // A deputy is an agent. Past the policy's ceiling only the operator approves.
  if (verdict.ceiling && !continuationAllowsRisk(verdict.ceiling, verdict.risk)) return false;
  if (DEPUTY_BLOCKED_REASON_RE.test(verdict.reason)) return false;
  return true;
}

/** What became of one permission request: the five outcomes the record keeps. */
export type PermissionDecisionKind = "approved" | "asked" | "denied" | "closed" | "answered";

/** One decision, told to the audit log once it happens. */
export type PermissionDecisionLog = {
  decision: PermissionDecisionKind;
  requestId: string;
  record: QuestionRecord;
  prompt?: ManagedPermissionPrompt;
  /** The supervisor's verdict: the rule that decided or asked, and the risk. */
  verdict?: PermissionSupervisorVerdict;
  /** The decision sent, for an answer or an automatic approve or deny. */
  answer?: PermissionDecision;
  via?: PermissionAnswerVia;
  /** The deputized orchestrator agent id when `via === "deputy"`. */
  deputyId?: string;
  /** False when keys were sent but delivery was not confirmed. */
  delivered?: boolean;
  reason: string;
};

export class PermissionDeliveryUnconfirmedError extends Error { readonly failureCause = "harness_error" as const; }
/** Nothing can answer this request any more. Its record is settled. */
export class PermissionRequestEndedError extends Error {
  constructor(message: string, readonly sessionOpen: boolean) { super(message); }
}

/** Raised when a session's permission observer flaps too fast; pauses alerts and auto-approvals. */
export class PermissionFlapBreakerError extends Error {
  constructor(readonly sessionId: string, readonly cooldownUntil: number) {
    super(`Permission observer unstable for ${sessionId}; open the terminal to answer.`);
  }
}

export const PERMISSION_FLAP_THRESHOLD = 4;
export const PERMISSION_FLAP_WINDOW_MS = 15_000;
export const PERMISSION_FLAP_COOLDOWN_MS = 60_000;
export const DEFAULT_TRANSIENT_MISSES_BEFORE_CLOSE = 2;

export type PendingBrokerPermission = {
  id: string;
  sessionId: string;
  projectRoot: string;
  version: string;
  text: string;
  title: string;
  harness?: string;
  risk?: string;
  actionKind: "command" | "file_change" | "tool_call" | "subagent";
  detail: string | null;
  /** The harness's own session id, when `sessionId` names Scout's session. */
  harnessSessionId?: string;
  /** The flight the prompt holds. Null for a session no task is running in. */
  invocationId: string | null;
  flightId: string | null;
  /** The scopes the harness offers. A decision outside them is refused. */
  decisions: PermissionDecision[];
  summary: string;
  /** The prompt starts a sign-in the operator must finish. */
  auth: boolean;
  actionUrl: string | null;
  createdAt: number;
  /** What held the call: a rule, a signal, the mode, a guard, the reviewer, the breaker, its size, or nothing that assessed it. */
  heldBy: PermissionHeldBy;
  /** Why it waits, in one line. */
  reason: string;
};

/** What `GET /v1/permissions/pending` serves: open requests, without the secrets their commands carry. */
export function pendingPermissionsView(
  permissions: readonly PendingBrokerPermission[],
  filter: { id?: string; sessionId?: string } = {},
): PendingBrokerPermission[] {
  return permissions
    .filter((item) => !filter.id || item.id === filter.id)
    .filter((item) => !filter.sessionId || item.sessionId === filter.sessionId || item.harnessSessionId === filter.sessionId)
    .map((item) => ({
      ...item,
      text: redactPromptText(item.text),
      title: redactPromptText(item.title),
      detail: item.detail === null ? null : redactPromptText(item.detail),
      reason: redactPromptText(item.reason),
    }));
}

export type PermissionReattachment = { prompt?: ManagedPermissionPrompt; sessionOpen: boolean };
type PermissionRequest = { sessionId: string; projectRoot: string; version: string; invocationId?: string; flightId?: string; harnessSessionId?: string;
  decisions?: PermissionDecision[]; nodeId?: string; native?: Record<string, unknown> };
type Pending = {
  invocationId: string;
  prompt: ManagedPermissionPrompt;
  busy: boolean;
  done: boolean;
  adopted?: boolean;
  flightWaiting?: boolean;
  /** Set while this prompt holds its flight, so the flight can show it again when another prompt settles. */
  waitDetail?: PermissionWaitDetail;
  held?: boolean;
  autoApplyAt?: number;
  autoApplyTimer?: ReturnType<typeof setTimeout>;
  canAutoApply?: () => boolean | Promise<boolean>;
  error?: Error;
  settled: Promise<void>;
  resolveSettled: () => void;
};

function clearAutoApplyTimer(pending: Pending | undefined): void {
  if (!pending?.autoApplyTimer) return;
  clearTimeout(pending.autoApplyTimer);
  pending.autoApplyTimer = undefined;
}
type SessionFlapState = { unstableWithdrawals: number[]; trippedUntil: number; warnedUntil: number };

function createPending(input: Omit<Pending, "settled" | "resolveSettled">): Pending {
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
  return { ...input, settled, resolveSettled };
}

const ENDED_FLIGHT_STATES = ["cancelled", "failed", "completed"];

/** A native hook names the harness session. Scout's launch handle can differ.
 * Only a single current dispatch can own the prompt. This associates a wait
 * with its task and leaves the decision with the existing permission service. */
export function findActivePermissionInvocation(
  sessionId: string,
  harness: string | undefined,
  source: {
    nodeId: string;
    snapshot: Pick<RuntimeRegistrySnapshot, "flights" | "endpoints">;
    current: (invocationId: string) => Pick<FlightRecord, "id"> | null | undefined;
    invocation: (invocationId: string) => Pick<InvocationRequest, "conversationId" | "execution"> | null | undefined;
  },
): { invocationId: string; flightId: string; conversationId?: string } | null {
  const needle = sessionId.trim();
  if (!needle) return null;
  let match: FlightRecord | undefined;
  for (const flight of Object.values(source.snapshot.flights)) {
    if (ENDED_FLIGHT_STATES.includes(flight.state)) continue;
    const trace = flightSessionTrace(flight).at(-1);
    if (trace) {
      if (trace.endedAt !== undefined || (trace.nodeId && trace.nodeId !== source.nodeId)) continue;
      const observedHarness = trace.harness ?? trace.executionResolution?.harness?.resolved;
      if (harness && observedHarness && observedHarness !== harness) continue;
      const nativeMatch = trace.nodeId === source.nodeId && harness && observedHarness === harness
        && trace.executionResolution?.sessionId === needle;
      if (trace.sessionId !== needle && !nativeMatch) continue;
    } else {
      // Older dispatches may have only the requested session or an endpoint.
      const declared = flight.metadata?.sessionId === needle
        || source.invocation(flight.invocationId)?.execution?.targetSessionId === needle;
      if (!declared && !Object.values(source.snapshot.endpoints).some(ep =>
        ep.agentId === flight.targetAgentId && ep.nodeId === source.nodeId
        && (!harness || ep.harness === harness) && ep.sessionId === needle
      )) continue;
    }
    if (source.current(flight.invocationId)?.id !== flight.id) continue;
    if (match) return null;
    match = flight;
  }
  if (!match) return null;
  const conversationId = source.invocation(match.invocationId)?.conversationId;
  return {
    invocationId: match.invocationId,
    flightId: match.id,
    ...(conversationId ? { conversationId } : {}),
  };
}

export class BrokerPermissionService {
  private readonly pending = new Map<string, Pending>();
  private readonly adopting = new Map<string, Promise<Pending>>();
  private readonly flaps = new Map<string, SessionFlapState>();
  private reconciling?: Promise<{ adopted: string[]; closed: string[]; failed: string[] }>;
  constructor(private readonly deps: {
    conversationForSession?: (sessionId: string) => string | null;
    /** Finds the active managed invocation/flight running on a native harness sessionId, if any. */
    invocationForSession?: (sessionId: string, harness?: string) => { invocationId: string; flightId?: string; conversationId?: string } | null;
    operatorId: string;
    nodeId: string;
    createId: () => string;
    record: (record: QuestionRecord) => Promise<unknown>;
    read: (id: string) => QuestionRecord | undefined;
    /** Open question records, scanned when the service reconciles. */
    requests: () => QuestionRecord[];
    flight: (invocationId: string) => FlightRecord | undefined;
    /** Whether this runtime ran the invocation. Places records written before they carried a node. */
    localInvocation: (invocationId: string) => boolean;
    /** Finds the prompt a session still shows for a record whose waiter was lost. */
    reattach: (request: { sessionId: string; projectRoot: string; text: string; native?: Record<string, unknown> }) => Promise<PermissionReattachment>;
    transition: (invocationId: string, state: "waiting" | "running", requestId: string | null, detail?: PermissionWaitDetail) => Promise<unknown>;
    notify: (invocation: InvocationRequest, record: QuestionRecord, prompt: ManagedPermissionPrompt) => void;
    /** The watcher's verdict. `invocation` is the flight's, when there is one: a chain grant is found from it. */
    supervisor?: (prompt: ManagedPermissionPrompt, invocation?: InvocationRequest) => PermissionSupervisorVerdict;
    /** Optional Tier 1 swarm deputy handler consulted before interrupting the human operator on non-red-line asks. */
    consultDeputy?: (input: DeputyConsultationInput) => Promise<DeputyPermissionDecision | null | undefined>;
    deputyTimeoutMs?: number;
    warn?: (message: string) => void;
    /** Told once per decision: an ask, an answer, an automatic approve or deny, or a close nobody answered. */
    log?: (entry: PermissionDecisionLog) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** Consecutive `isCurrent() === false` checks required before withdrawing a live prompt. Default 2. */
    transientMissesBeforeClose?: number;
    /** Flap circuit-breaker tuning: opens within window before pausing automatic handling and alerts. */
    flapThreshold?: number;
    flapWindowMs?: number;
    flapCooldownMs?: number;
  }) {}

  /** List currently pending, un-actuated permission requests owned by this broker. */
  listPending(): PendingBrokerPermission[] {
    const results: PendingBrokerPermission[] = [];
    const seen = new Set<string>();
    const toEntry = (id: string, record: QuestionRecord, prompt?: ManagedPermissionPrompt): PendingBrokerPermission | null => {
      if (record.state !== "open" || actuationAttempted(record)) return null;
      const req = permissionRequest(record);
      if (!req) return null;
      const verdict = record.metadata?.permissionVerdict as { risk?: unknown } | undefined;
      const risk = typeof verdict?.risk === "string" ? verdict.risk : prompt?.supervisorVerdict?.risk;
      const nativeMeta = req.native as { harness?: unknown; toolName?: unknown } | undefined;
      const harness = prompt?.harness
        ?? (typeof nativeMeta?.harness === "string" && nativeMeta.harness.trim() ? nativeMeta.harness.trim() : undefined);
      const view = prompt?.view;
      const actionKind: PendingBrokerPermission["actionKind"] =
        view?.view === "turn.approve.command"
          ? "command"
          : view?.view === "turn.approve.edit"
            ? "file_change"
            : "tool_call";
      const title =
        view?.view === "turn.approve.command"
          ? "Approve Command"
          : view?.view === "turn.approve.edit"
            ? "Approve File Change"
            : view?.view === "turn.approve.tool"
              ? `Approve ${view.tool || "Tool Call"}`
              : (typeof nativeMeta?.toolName === "string" && nativeMeta.toolName.trim()
                ? `Approve ${nativeMeta.toolName.trim()}`
                : (record.title?.trim() || "Permission request"));
      const detail =
        view?.view === "turn.approve.command"
          ? (view.command?.trim() || null)
          : view?.view === "turn.approve.edit"
            ? (view.files[0]?.path?.trim() || view.summary?.trim() || null)
            : view?.view === "turn.approve.tool"
              ? (view.summary?.trim() || view.tool?.trim() || null)
              : (req.projectRoot || null);
      const blocker = summarizePermissionBlocker(prompt ?? { text: record.summary });
      const harnessSessionId = prompt?.harnessSessionId ?? req.harnessSessionId;
      return {
        id,
        sessionId: prompt?.sessionId ?? req.sessionId,
        projectRoot: prompt?.projectRoot ?? req.projectRoot,
        version: prompt?.version ?? req.version,
        text: prompt?.text ?? record.summary ?? record.title ?? "Permission request",
        title,
        ...(harness ? { harness } : {}),
        ...(risk ? { risk } : {}),
        actionKind,
        detail,
        ...(harnessSessionId ? { harnessSessionId } : {}),
        invocationId: req.invocationId ?? null,
        flightId: req.flightId ?? null,
        decisions: [...(prompt?.decisions ?? req.decisions ?? [])],
        summary: blocker.summary,
        auth: blocker.auth,
        actionUrl: blocker.actionUrl ?? null,
        createdAt: record.createdAt,
        ...permissionHold((record.metadata?.permissionVerdict ?? prompt?.supervisorVerdict) as Record<string, unknown> | null | undefined),
      };
    };

    for (const [id, pending] of this.pending) {
      if (pending.done || pending.busy) continue;
      const record = this.deps.read(id);
      if (!record) continue;
      const entry = toEntry(id, record, pending.prompt);
      if (entry) {
        seen.add(id);
        results.push(entry);
      }
    }
    for (const record of this.deps.requests()) {
      if (seen.has(record.id) || !this.owns(record)) continue;
      const entry = toEntry(record.id, record);
      if (entry) {
        seen.add(record.id);
        results.push(entry);
      }
    }
    return results.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /** True while this session's flap circuit-breaker is tripped. */
  isSessionFlapTripped(sessionId: string): boolean {
    const state = this.flaps.get(sessionId);
    return Boolean(state && state.trippedUntil > this.now());
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private findOpenPending(sessionId: string, version: string): { id: string; pending: Pending } | null {
    for (const [id, pending] of this.pending) {
      if (!pending.done && pending.prompt.sessionId === sessionId && pending.prompt.version === version) {
        return { id, pending };
      }
    }
    return null;
  }

  /**
   * Checks whether `sessionId` is currently in flap-breaker cooldown.
   * Only unstable unattended withdrawals (vanished prompts / expired hook leases)
   * count toward tripping the breaker—legitimate distinct RPC approvals never do.
   */
  private assertNotFlapping(sessionId: string): void {
    const state = this.flaps.get(sessionId);
    if (state && state.trippedUntil > this.now()) {
      throw new PermissionFlapBreakerError(sessionId, state.trippedUntil);
    }
  }

  private recordUnstableWithdrawal(sessionId: string): void {
    const threshold = this.deps.flapThreshold ?? PERMISSION_FLAP_THRESHOLD;
    if (threshold <= 0) return;
    const windowMs = this.deps.flapWindowMs ?? PERMISSION_FLAP_WINDOW_MS;
    const cooldownMs = this.deps.flapCooldownMs ?? PERMISSION_FLAP_COOLDOWN_MS;
    const current = this.now();
    let state = this.flaps.get(sessionId);
    if (!state) {
      state = { unstableWithdrawals: [], trippedUntil: 0, warnedUntil: 0 };
      this.flaps.set(sessionId, state);
    }
    state.unstableWithdrawals = state.unstableWithdrawals.filter((at) => current - at <= windowMs);
    state.unstableWithdrawals.push(current);
    if (state.unstableWithdrawals.length >= threshold) {
      state.trippedUntil = current + cooldownMs;
      state.unstableWithdrawals = [];
      if (state.warnedUntil <= current) {
        state.warnedUntil = state.trippedUntil;
        this.deps.warn?.(
          `[openscout-runtime] permission observer unstable for ${sessionId} (${threshold} unattended withdrawals in ${Math.round(windowMs / 1000)}s); `
          + `circuit breaker active for ${Math.round(cooldownMs / 1000)}s — answer in terminal.`,
        );
      }
    }
  }

  async wait(invocation: InvocationRequest, prompt: ManagedPermissionPrompt): Promise<void> {
    const existing = this.findOpenPending(prompt.sessionId, prompt.version);
    if (existing) {
      await existing.pending.settled;
      if (existing.pending.error) throw existing.pending.error;
      return;
    }
    this.assertNotFlapping(prompt.sessionId);
    const id = this.deps.createId();
    const flight = this.deps.flight(invocation.id);
    // A watcher that throws never approves: the call waits for the operator,
    // with the record and its card made as for any other ask.
    let automatic: PermissionSupervisorVerdict | null | undefined;
    try {
      automatic = prompt.supervisorVerdict === undefined ? this.deps.supervisor?.(prompt, invocation) : prompt.supervisorVerdict;
    } catch (error) {
      automatic = { act: "notify", reason: "watcher error", risk: "unknown", grant: "error" };
      this.deps.warn?.(`[openscout-runtime] permission watcher error: ${error instanceof Error ? error.message : String(error)}`);
    }
    const deputyId = extractSwarmDeputyId(invocation, this.deps.operatorId);
    const deputyEligible = Boolean(deputyId && isDeputyEligiblePermission(prompt, automatic));
    const initialNextMoveOwnerId = deputyEligible && deputyId && this.deps.consultDeputy
      ? deputyId
      : this.deps.operatorId;
    const record: QuestionRecord = {
      id, kind: "question", state: "open", acceptanceState: "none",
      title: "Permission request", summary: prompt.text,
      createdById: invocation.targetAgentId, askedById: invocation.targetAgentId,
      ownerId: this.deps.operatorId, nextMoveOwnerId: initialNextMoveOwnerId,
      conversationId: invocation.conversationId,
      createdAt: Date.now(), updatedAt: Date.now(),
      metadata: {
        ...(brokerAttributionFromMetadata(invocation.metadata) ? { attribution: brokerAttributionFromMetadata(invocation.metadata) } : {}),
        permissionRequest: { sessionId: prompt.sessionId, projectRoot: prompt.projectRoot, nodeId: this.deps.nodeId,
          ...(prompt.harness ? { harness: prompt.harness } : {}),
          ...(prompt.harnessSessionId ? { harnessSessionId: prompt.harnessSessionId } : {}),
          ...(prompt.display ? { display: prompt.display } : {}),
          ...(deputyEligible && deputyId ? { deputyId } : {}),
          invocationId: invocation.id, flightId: flight?.id, version: prompt.version, decisions: prompt.decisions, decisionLabels: prompt.decisionLabels },
        ...(automatic ? { permissionVerdict: verdictSummary(automatic) } : {}),
      },
    };
    const pending = createPending({ invocationId: invocation.id, prompt, busy: false, done: false });
    this.pending.set(id, pending);
    try {
      await this.deps.record(record);
      while (pending.busy && !pending.done) await this.sleep(500);
      if (pending.error) throw pending.error;
      // A deny rule answers "no" itself when the harness offers it; otherwise the operator is asked.
      const automaticDecision = automatic?.act === "continue" ? "once"
        : automatic?.act === "deny" && prompt.decisions.includes("deny") ? "deny" : null;
      if (!pending.done && automatic && automaticDecision) {
        try {
          await this.decide(id, prompt.version, automaticDecision, automatic);
        } catch (error) {
          this.deps.notify(invocation, this.deps.read(id) ?? record, prompt);
          throw error;
        }
      }
      const waitDetail = permissionWaitDetail(prompt);
      if (!pending.done) pending.waitDetail = waitDetail;
      if (!pending.done && deputyEligible && deputyId && automatic && this.deps.consultDeputy) {
        await this.deps.transition(invocation.id, "waiting", id, waitDetail);
        const timeoutMs = Math.max(10, this.deps.deputyTimeoutMs ?? DEFAULT_DEPUTY_TIMEOUT_MS);
        const consultation = new AbortController();
        let deputyReply: DeputyPermissionDecision | null | undefined = null;
        let deputyTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          deputyReply = await Promise.race([
            this.deps.consultDeputy({
              invocation,
              record: this.deps.read(id) ?? record,
              prompt,
              deputyId,
              signal: consultation.signal,
              timeoutMs,
              verdict: automatic,
            }),
            pending.settled.then(() => null),
            new Promise<null>((resolve) => {
              deputyTimer = setTimeout(() => resolve(null), timeoutMs);
              deputyTimer.unref?.();
            }),
          ]);
        } catch (error) {
          this.deps.warn?.(`[openscout-runtime] deputy consultation failed for ${id}: ${error instanceof Error ? error.message : String(error)}`);
          deputyReply = null;
        } finally {
          consultation.abort();
          if (deputyTimer) clearTimeout(deputyTimer);
        }

        if (!pending.done && deputyReply && (deputyReply.decision === "once" || deputyReply.decision === "deny")
          && prompt.decisions.includes(deputyReply.decision)) {
          await this.decideAsDeputy(id, prompt.version, deputyReply.decision, deputyId, deputyReply.reason, automatic);
        } else if (!pending.done) {
          const current = this.deps.read(id) ?? record;
          const prevReq = (current.metadata?.permissionRequest && typeof current.metadata.permissionRequest === "object")
            ? { ...(current.metadata.permissionRequest as Record<string, unknown>), deputyEscalated: true }
            : { deputyId, deputyEscalated: true };
          const escalated: QuestionRecord = {
            ...current,
            nextMoveOwnerId: this.deps.operatorId,
            updatedAt: Date.now(),
            metadata: { ...current.metadata, permissionRequest: prevReq },
          };
          await this.deps.record(escalated);
          this.deps.notify(invocation, escalated, prompt);
          this.log({ decision: "asked", requestId: id, record: escalated, prompt, verdict: automatic,
            reason: automatic.reason });
        }
      } else if (!pending.done) {
        await this.deps.transition(invocation.id, "waiting", id, waitDetail);
        this.deps.notify(invocation, record, prompt);
        this.log({ decision: "asked", requestId: id, record, prompt, ...(automatic ? { verdict: automatic } : {}),
          reason: automatic?.reason ?? "no supervisor" });
      }
      const missesRequired = Math.max(1, this.deps.transientMissesBeforeClose ?? DEFAULT_TRANSIENT_MISSES_BEFORE_CLOSE);
      let consecutiveMisses = 0;
      while (!pending.done) {
        await this.sleep(500);
        const currentFlight = this.deps.flight(invocation.id);
        if (currentFlight && ENDED_FLIGHT_STATES.includes(currentFlight.state)) {
          throw new Error("Permission request's flight is no longer active.");
        }
        if (pending.busy || pending.done) continue;
        const stillCurrent = await prompt.isCurrent();
        if (pending.busy || pending.done) continue;
        if (stillCurrent) {
          consecutiveMisses = 0;
        } else if (++consecutiveMisses >= missesRequired) {
          this.recordUnstableWithdrawal(prompt.sessionId);
          await this.close(id, "Prompt is no longer present", "closed", null);
          pending.done = true;
          this.logClosed(id, "Prompt is no longer present");
        }
      }
      if (pending.error) throw pending.error;
      await this.releaseFlight(invocation.id);
    } catch (error) {
      pending.error ??= error instanceof Error ? error : new Error(String(error));
      if (!pending.done) {
        await this.close(id, "Permission wait ended without a decision", "declined", null).catch(() => undefined);
        this.logClosed(id, "Permission wait ended without a decision");
      }
      throw error;
    } finally {
      clearAutoApplyTimer(pending);
      pending.done = true;
      pending.resolveSettled();
      this.pending.delete(id);
    }
  }

  /**
   * A native session's permission hook may belong to a running task or
   * to a standalone session. The caller holds the hook and ends the
   * request with `withdraw` when the session stops waiting; `decide` answers
   * it through `prompt.answer`, as any other request. Resolves its id.
   */
  async raise(input: {
    /** The id the caller already gave its hook. Default: a new one. */
    id?: string;
    /** Raise even while the flap breaker is open: the session has no dialog, so nothing else would show the call. */
    duringCooldown?: boolean;
    prompt: ManagedPermissionPrompt;
    actorId: string;
    native: Record<string, unknown>;
    verdict?: PermissionSupervisorVerdict;
    autoApplyDelayMs?: number;
    autoApplyVerdict?: PermissionSupervisorVerdict;
    /** A fresh policy check left the dialog waiting for a person. */
    onAutoApplyRevoked?: () => void;
    canAutoApply?: () => boolean | Promise<boolean>;
    classifier?: JevPermissionClassification;
  }): Promise<string> {
    const { prompt } = input;
    const existing = this.findOpenPending(prompt.sessionId, prompt.version);
    if (existing) return existing.id;
    if (!input.duringCooldown) this.assertNotFlapping(prompt.sessionId);
    const activeInvocation = this.deps.invocationForSession?.(prompt.sessionId, prompt.harness) ?? null;
    const conversationId = activeInvocation?.conversationId ?? this.deps.conversationForSession?.(prompt.sessionId) ?? null;
    const id = input.id ?? this.deps.createId();
    const delayMs = typeof input.autoApplyDelayMs === "number" && Number.isFinite(input.autoApplyDelayMs) && input.autoApplyDelayMs > 0
      && input.autoApplyVerdict && prompt.decisions.includes("once")
      ? Math.round(input.autoApplyDelayMs)
      : 0;
    const autoApplyAt = delayMs > 0 ? this.now() + delayMs : undefined;
    const waitDetail = permissionWaitDetail(prompt);
    const record: QuestionRecord = {
      id, kind: "question", state: "open", acceptanceState: "none",
      title: "Permission request", summary: prompt.text,
      createdById: input.actorId, askedById: input.actorId,
      ...(conversationId ? { conversationId } : {}),
      ownerId: this.deps.operatorId, nextMoveOwnerId: this.deps.operatorId,
      createdAt: Date.now(), updatedAt: Date.now(),
      metadata: {
        permissionRequest: {
          sessionId: prompt.sessionId, projectRoot: prompt.projectRoot, nodeId: this.deps.nodeId,
          ...(activeInvocation?.invocationId ? { invocationId: activeInvocation.invocationId } : {}),
          ...(activeInvocation?.flightId ? { flightId: activeInvocation.flightId } : {}),
          version: prompt.version, decisions: prompt.decisions, decisionLabels: prompt.decisionLabels, native: input.native,
          ...(autoApplyAt !== undefined ? { autoApplyAt } : {}),
          ...(input.classifier ? { classifier: input.classifier } : {}),
        },
        ...(input.verdict ? { permissionVerdict: verdictSummary(input.verdict) } : {}),
      },
    };
    const pending = createPending({
      invocationId: activeInvocation?.invocationId ?? "", prompt, busy: false, done: false, adopted: true,
      ...(autoApplyAt !== undefined ? { autoApplyAt } : {}),
      ...(input.canAutoApply ? { canAutoApply: input.canAutoApply } : {}),
    });
    this.pending.set(id, pending);
    try {
      await this.deps.record(record);
    } catch (error) {
      pending.error = error instanceof Error ? error : new Error(String(error));
      pending.done = true;
      pending.resolveSettled();
      this.pending.delete(id);
      throw error;
    }
    const transitionWaiting = async () => {
      if (!activeInvocation?.invocationId || pending.done || pending.flightWaiting) return;
      pending.flightWaiting = true;
      pending.waitDetail = waitDetail;
      await this.deps.transition(activeInvocation.invocationId, "waiting", id, waitDetail).catch(() => {
        pending.flightWaiting = false;
        pending.waitDetail = undefined;
      });
    };
    const logAsked = (current: QuestionRecord) => this.log({
      decision: "asked", requestId: id, record: current, prompt, ...(input.verdict ? { verdict: input.verdict } : {}),
      reason: input.verdict?.reason ?? "no supervisor",
    });
    if (delayMs > 0 && input.autoApplyVerdict) {
      const verdict = input.autoApplyVerdict;
      pending.autoApplyTimer = setTimeout(() => {
        pending.autoApplyTimer = undefined;
        if (pending.done || pending.busy || pending.held) return;
        void (async () => {
          if (pending.canAutoApply) {
            let stillAllowed = false;
            try {
              stillAllowed = Boolean(await pending.canAutoApply());
            } catch {
              stillAllowed = false;
            }
            if (!stillAllowed) {
              if (pending.done || pending.busy || pending.held) return;
              pending.autoApplyAt = undefined;
              const current = this.deps.read(id);
              if (current?.state === "open" && !pending.done && !pending.busy) {
                const prevReq = (current.metadata?.permissionRequest && typeof current.metadata.permissionRequest === "object")
                  ? { ...(current.metadata.permissionRequest as Record<string, unknown>) }
                  : {};
                delete prevReq.autoApplyAt;
                await this.deps.record({
                  ...current,
                  updatedAt: Date.now(),
                  metadata: { ...current.metadata, permissionRequest: prevReq },
                }).catch(() => undefined);
                const waiting = this.deps.read(id);
                if (!pending.done && !pending.busy && !pending.held && waiting?.state === "open") {
                  await transitionWaiting();
                  logAsked(waiting);
                  input.onAutoApplyRevoked?.();
                }
              }
              return;
            }
          }
          if (pending.done || pending.busy || pending.held) return;
          await this.decide(id, prompt.version, "once", verdict);
        })().catch((error) => {
          this.deps.warn?.(`[openscout-runtime] delayed permission auto-apply skipped for ${id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }, delayMs);
      pending.autoApplyTimer.unref?.();
    } else {
      await transitionWaiting();
      logAsked(record);
    }
    return id;
  }

  /**
   * Cancels any pending auto-apply countdown on an open permission request so
   * the operator can inspect and answer it at their own pace.
   */
  async hold(id: string, version?: string): Promise<{ ok: true; held: true; wasArmed: boolean }> {
    const opened = this.deps.read(id);
    if (!opened || opened.state !== "open") throw new PermissionRequestEndedError("Permission request is already settled.", false);
    const pending = this.pending.get(id);
    if (!pending || pending.done) throw new PermissionRequestEndedError("Permission request is already settled.", false);
    if (pending.busy) throw new Error("Permission request is already being answered.");
    if (version && pending.prompt.version !== version) throw new Error("Permission request changed. Refresh.");
    if (actuationAttempted(opened)) {
      throw new Error("A decision may already have been sent. Open the session.");
    }
    const wasArmed = Boolean(pending.autoApplyTimer || pending.autoApplyAt);
    clearAutoApplyTimer(pending);
    pending.held = true;
    pending.autoApplyAt = undefined;
    const prevReq = (opened.metadata?.permissionRequest && typeof opened.metadata.permissionRequest === "object")
      ? { ...(opened.metadata.permissionRequest as Record<string, unknown>) }
      : {};
    delete prevReq.autoApplyAt;
    prevReq.heldByOperator = true;
    try {
      await this.deps.record({
        ...opened,
        updatedAt: Date.now(),
        metadata: {
          ...opened.metadata,
          permissionRequest: prevReq,
        },
      });
    } catch (error) {
      this.deps.warn?.(`[openscout-runtime] failed to persist hold state for ${id} (timer cancelled): ${error instanceof Error ? error.message : String(error)}`);
    }
    return { ok: true, held: true, wasArmed };
  }

  /**
   * The session stopped waiting on a raised request (answered at its terminal,
   * or its hook went away): settle the record. A decision being delivered
   * right now wins; its own close settles the record.
   */
  async withdraw(id: string, answer: string, options: { unstable?: boolean } = {}): Promise<void> {
    const pending = this.pending.get(id);
    if (pending?.busy) return;
    if (pending) {
      clearAutoApplyTimer(pending);
      if (options.unstable ?? /no longer present|lease expired/i.test(answer)) {
        this.recordUnstableWithdrawal(pending.prompt.sessionId);
      }
      pending.done = true;
      pending.resolveSettled();
      this.pending.delete(id);
    }
    const record = this.deps.read(id);
    if (record?.state === "open") {
      await this.close(id, answer, "closed", null);
      this.logClosed(id, answer);
    }
    if (pending?.flightWaiting && pending.invocationId) {
      pending.flightWaiting = false;
      await this.releaseFlight(pending.invocationId).catch(() => undefined);
    }
  }

  /** A harness can show several prompts at once. The flight runs again when none of them holds it. */
  private async releaseFlight(invocationId: string): Promise<void> {
    const next = [...this.pending].find(([, pending]) =>
      !pending.done && pending.waitDetail && pending.invocationId === invocationId);
    if (next) await this.deps.transition(invocationId, "waiting", next[0], next[1].waitDetail);
    else await this.deps.transition(invocationId, "running", null);
  }

  /** Audit failure never blocks a decision: the record already carries it. */
  private log(entry: PermissionDecisionLog): void {
    try { this.deps.log?.(entry); } catch { /* The record already carries the decision. */ }
  }

  private logClosed(id: string, reason: string, via?: PermissionAnswerVia): void {
    const record = this.deps.read(id);
    if (record) this.log({ decision: "closed", requestId: id, record, ...(via ? { via } : {}), reason });
  }

  private logAnswer(id: string, prompt: ManagedPermissionPrompt, decision: PermissionDecision, delivered: boolean,
    automatic?: PermissionSupervisorVerdict, via?: PermissionAnswerVia, deputy?: { id: string; reason?: string }): void {
    const record = this.deps.read(id);
    if (!record) return;
    const isDeputy = via === "deputy" && Boolean(deputy?.id);
    this.log({
      decision: (automatic || isDeputy) ? (decision === "deny" ? "denied" : "approved") : "answered",
      requestId: id, record, prompt, answer: decision, delivered,
      ...(isDeputy
        ? { via: "deputy" as const, deputyId: deputy!.id, ...(automatic ? { verdict: automatic } : {}) }
        : automatic ? { verdict: automatic, via: "watcher" as const } : via ? { via } : {}),
      reason: isDeputy
        ? (deputy!.reason?.trim() || `deputized orchestrator ${deputy!.id} chose ${decision}`)
        : automatic?.reason ?? (delivered ? `the operator chose ${decision}` : "decision delivery unconfirmed"),
    });
  }

  /**
   * Settles an open Tier 1 permission request on behalf of the swarm's deputized
   * orchestrator. Deputies can only issue `once` or `deny` (never permanent project
   * rules) and cannot override Tier 2 red lines.
   */
  async decideAsDeputy(
    id: string,
    version: string,
    decision: PermissionDecision,
    deputyId: string,
    deputyReason?: string,
    verdict?: PermissionSupervisorVerdict,
  ): Promise<void> {
    if (decision !== "once" && decision !== "deny") {
      throw new Error("Deputized orchestrators can only grant once or deny.");
    }
    const opened = this.deps.read(id);
    if (!opened || opened.state !== "open") {
      throw new PermissionRequestEndedError("Permission request is already settled.", false);
    }
    const reqMeta = opened.metadata?.permissionRequest as Record<string, unknown> | undefined;
    const authorizedDeputy = typeof reqMeta?.deputyId === "string" ? reqMeta.deputyId : undefined;
    if (!authorizedDeputy || authorizedDeputy !== deputyId || reqMeta?.deputyEscalated === true) {
      throw new Error("Caller is not the deputized orchestrator for this permission request.");
    }
    const pending = this.pending.get(id) ?? await this.adopt(opened);
    const record = this.deps.read(id) ?? opened;
    if (record.state !== "open" || pending.done) {
      throw new PermissionRequestEndedError("Permission request is already settled.", false);
    }
    const effectiveVerdict = verdict ?? pending.prompt.supervisorVerdict ?? this.deps.supervisor?.(pending.prompt);
    if (!isDeputyEligiblePermission(pending.prompt, effectiveVerdict)) {
      throw new Error("Permission request requires direct operator approval.");
    }
    if (pending.busy) throw new Error("Permission request is already being answered.");
    if (pending.prompt.version !== version) throw new Error("Permission request changed. Refresh.");
    if (!pending.prompt.decisions.includes(decision)) throw new Error("The harness does not offer this permission scope.");
    if (actuationAttempted(record)) {
      throw new Error("A decision may already have been sent. Open the session.");
    }
    pending.busy = true;
    clearAutoApplyTimer(pending);
    let actuated = false;
    try {
      if (!await pending.prompt.isCurrent()) throw new Error("Permission prompt is no longer present. Refresh.");
      const parent = brokerAttributionFromMetadata(record.metadata);
      const attribution: ScoutAttribution = {
        actorId: deputyId,
        rootActorId: parent?.rootActorId ?? this.deps.operatorId,
        source: "system",
        ...(parent?.rootPeerKeyId ? { rootPeerKeyId: parent.rootPeerKeyId } : {}),
      };
      const reason = deputyReason?.trim() || `deputized orchestrator ${deputyId} chose ${decision}`;
      await this.deps.record({
        ...record,
        updatedAt: Date.now(),
        metadata: {
          ...record.metadata,
          permissionActuation: {
            decision,
            at: Date.now(),
            status: "attempt",
            attribution,
            via: "deputy",
            initiatedBy: deputyId,
            reason,
            grant: effectiveVerdict.grant,
            risk: effectiveVerdict.risk,
          },
        },
      });
      const flight = pending.adopted ? undefined : this.deps.flight(pending.invocationId);
      if (flight && ENDED_FLIGHT_STATES.includes(flight.state)) {
        throw new Error("Permission request's flight is no longer active.");
      }
      actuated = true;
      await pending.prompt.answer(decision);
      await this.close(id, decision, "closed", deputyId);
      pending.done = true;
      pending.resolveSettled();
      this.logAnswer(id, pending.prompt, decision, true, effectiveVerdict, "deputy", { id: deputyId, reason });
    } catch (error) {
      const sent = actuated;
      pending.error = actuated
        ? new PermissionDeliveryUnconfirmedError(error instanceof Error ? error.message : String(error))
        : error instanceof Error ? error : new Error(String(error));
      pending.done = true;
      pending.resolveSettled();
      await this.close(id, `Decision delivery unconfirmed: ${error instanceof Error ? error.message : String(error)}`, "declined", deputyId)
        .catch(() => undefined);
      if (sent) this.logAnswer(id, pending.prompt, decision, false, effectiveVerdict, "deputy", { id: deputyId, reason: deputyReason });
      throw pending.error;
    } finally {
      pending.busy = false;
      if (pending.adopted && pending.done && this.pending.get(id) === pending) this.pending.delete(id);
    }
  }

  async decide(id: string, version: string, decision: PermissionDecision, automatic?: PermissionSupervisorVerdict, operatorAttribution?: ScoutAttribution, via?: PermissionAnswerVia): Promise<void> {
    const opened = this.deps.read(id);
    if (!opened || opened.state !== "open") throw new PermissionRequestEndedError("Permission request is already settled.", false);
    // A restart loses the waiter. Rebind to the session, or settle the record.
    const pending = this.pending.get(id) ?? await this.adopt(opened);
    const record = this.deps.read(id) ?? opened;
    if (record.state !== "open" || pending.done) throw new PermissionRequestEndedError("Permission request is already settled.", false);
    if (pending.busy) throw new Error("Permission request is already being answered.");
    if (pending.prompt.version !== version) throw new Error("Permission request changed. Refresh.");
    if (!pending.prompt.decisions.includes(decision)) throw new Error("The harness does not offer this permission scope.");
    // A recorded attempt means keys may already have reached the harness.
    if (actuationAttempted(record)) {
      throw new Error("A decision may already have been sent. Open the session.");
    }
    pending.busy = true;
    clearAutoApplyTimer(pending);
    let actuated = false;
    try {
      if (!await pending.prompt.isCurrent()) throw new Error("Permission prompt is no longer present. Refresh.");
      const parent = brokerAttributionFromMetadata(record.metadata);
      // Under a chain grant the operator who made the grant answers for the approval.
      const attribution: ScoutAttribution = automatic
        ? { actorId: PERMISSION_SUPERVISOR_ACTOR_ID, rootActorId: automatic.chain?.grantedBy ?? parent?.rootActorId ?? PERMISSION_SUPERVISOR_ACTOR_ID, source: "system",
          ...(parent?.rootPeerKeyId ? { rootPeerKeyId: parent.rootPeerKeyId } : {}) }
        : {
          actorId: operatorAttribution?.actorId ?? this.deps.operatorId,
          rootActorId: parent?.rootActorId ?? operatorAttribution?.rootActorId ?? this.deps.operatorId,
          source: operatorAttribution?.source ?? "unverified",
          ...(operatorAttribution?.claimedActorId ? { claimedActorId: operatorAttribution.claimedActorId } : {}),
          ...(operatorAttribution?.peerKeyId ? { peerKeyId: operatorAttribution.peerKeyId } : {}),
          ...(parent?.rootPeerKeyId ?? operatorAttribution?.rootPeerKeyId
            ? { rootPeerKeyId: parent?.rootPeerKeyId ?? operatorAttribution?.rootPeerKeyId } : {}),
        };
      // Mark actuation durably before keys. A failed send is ambiguous: never replay automatically.
      await this.deps.record({ ...record, updatedAt: Date.now(), metadata: { ...record.metadata, permissionActuation: {
        decision, at: Date.now(), status: "attempt", attribution,
        // Which surface answered. `attribution.source` says how far the caller is trusted, not where it sat.
        ...(automatic ? { via: "watcher" } : via ? { via } : {}),
        ...(automatic ? { initiatedBy: PERMISSION_SUPERVISOR_ACTOR_ID, reason: automatic.reason, grant: automatic.grant, risk: automatic.risk } : {}),
        ...(automatic?.chain ? { grantedBy: automatic.chain.grantedBy, chain: automatic.chain.path } : {}),
      } } });
      // An adopted prompt outlived its flight. The session itself is still waiting on it.
      const flight = pending.adopted ? undefined : this.deps.flight(pending.invocationId);
      if (flight && ENDED_FLIGHT_STATES.includes(flight.state)) throw new Error("Permission request's flight is no longer active.");
      actuated = true;
      await pending.prompt.answer(decision);
      await this.close(id, decision, "closed", automatic ? PERMISSION_SUPERVISOR_ACTOR_ID : undefined);
      pending.done = true;
      pending.resolveSettled();
      if (pending.flightWaiting && pending.invocationId) {
        pending.flightWaiting = false;
        await this.releaseFlight(pending.invocationId).catch(() => undefined);
      }
      this.logAnswer(id, pending.prompt, decision, true, automatic, via);
    } catch (error) {
      const sent = actuated;
      pending.error = actuated
        ? new PermissionDeliveryUnconfirmedError(error instanceof Error ? error.message : String(error))
        : error instanceof Error ? error : new Error(String(error));
      // Settle before the close write: if that write fails too, this request
      // must still never be answerable again.
      pending.done = true;
      pending.resolveSettled();
      await this.close(id, `Decision delivery unconfirmed: ${error instanceof Error ? error.message : String(error)}`, "declined", automatic ? PERMISSION_SUPERVISOR_ACTOR_ID : undefined)
        .catch(() => undefined);
      // Keys that may have reached the harness are a decision; a refusal before any key is not.
      if (sent) this.logAnswer(id, pending.prompt, decision, false, automatic, via);
      throw pending.error;
    } finally {
      pending.busy = false;
      if (pending.adopted && pending.done && this.pending.get(id) === pending) this.pending.delete(id);
    }
  }

  /**
   * The operator stops waiting on an open request to them: a permission request
   * no session here waits on, or a question an agent asked. Sends nothing to any
   * session. A request a session still waits on is answered, not dismissed.
   */
  async dismiss(id: string): Promise<void> {
    // A rebind under way decides whether a session still waits on this request.
    await this.adopting.get(id)?.catch(() => undefined);
    const record = this.deps.read(id);
    if (!record || record.state !== "open") throw new PermissionRequestEndedError("Request is already settled.", false);
    if (record.ownerId !== this.deps.operatorId) throw new Error("Only requests to the operator can be dismissed.");
    const pending = this.pending.get(id);
    if (pending?.busy) throw new Error("Permission request is already being answered.");
    if (pending && !pending.done) throw new Error("The session is still waiting on this request. Allow or deny it.");
    await this.close(id, "Dismissed by the operator", "declined");
    this.logClosed(id, "Dismissed by the operator");
  }

  /**
   * Rebinds or settles every open request of this host that nothing waits on.
   * Runs after a restart and on a sweep, so no record outlives its prompt.
   */
  reconcile(): Promise<{ adopted: string[]; closed: string[]; failed: string[] }> {
    this.reconciling ??= (async () => {
      const result = { adopted: [] as string[], closed: [] as string[], failed: [] as string[] };
      for (const record of this.deps.requests()) {
        if (record.state !== "open" || !permissionRequest(record) || !this.owns(record) || this.pending.has(record.id)) continue;
        try {
          await this.adopt(record);
          result.adopted.push(record.id);
        } catch (error) {
          (error instanceof PermissionRequestEndedError ? result.closed : result.failed).push(record.id);
        }
      }
      return result;
    })().finally(() => { this.reconciling = undefined; });
    return this.reconciling;
  }

  /** Read the live waiter as well as the record. Expired hooks and withdrawn
   * prompts can leave a record behind. A review must match the live version. */
  alertState(id: string): import("./permission-alerts.js").PermissionAlertState {
    const pending = this.pending.get(id);
    // A decision can be waiting on hook delivery while the record still looks open.
    if (!pending || pending.done || pending.busy) return "closed";
    const record = this.deps.read(id);
    if (!record || record.state !== "open") return "closed";
    const request = record.metadata?.permissionRequest as Record<string, unknown> | undefined;
    if (pending.held || request?.heldByOperator === true) return "held";
    const verdict = record.metadata?.permissionVerdict as Record<string, unknown> | undefined;
    // Countdown records stay available for manual intervention without ringing.
    if (pending.autoApplyAt !== undefined) return "automatic";
    if (verdict?.signal || verdict?.held === "true") return "urgent";
    return { version: pending.prompt.version };
  }

  private adopt(record: QuestionRecord): Promise<Pending> {
    let adoption = this.adopting.get(record.id);
    if (!adoption) {
      adoption = this.bind(record).finally(() => this.adopting.delete(record.id));
      this.adopting.set(record.id, adoption);
    }
    return adoption;
  }

  private async bind(record: QuestionRecord): Promise<Pending> {
    const request = permissionRequest(record);
    if (!request) throw new Error("Not a permission request.");
    if (!this.owns(record)) throw new Error("Permission request belongs to another host.");
    // Keys may already have reached the harness. Never rebind and send again.
    if (actuationAttempted(record)) return this.settle(record.id, "A decision may already have been sent. Check the session.", true);
    // A failed lookup is not evidence that the prompt is gone. It throws, and the record stays for the next pass.
    const found = await this.deps.reattach({ sessionId: request.sessionId, projectRoot: request.projectRoot, text: record.summary ?? "",
      ...(request.native ? { native: request.native } : {}) });
    const current = this.deps.read(record.id);
    if (!current || current.state !== "open") throw new PermissionRequestEndedError("Permission request is already settled.", found.sessionOpen);
    const live = this.pending.get(record.id);
    if (live) return live;
    if (!found.prompt) {
      return this.settle(record.id, found.sessionOpen
        ? "The session no longer shows this prompt."
        : "Nothing is waiting on this request any more.", found.sessionOpen);
    }
    const prompt = found.prompt;
    if (prompt.version !== request.version) {
      // Same prompt, moved cursor: answers must carry the version shown now.
      await this.deps.record({ ...current, summary: prompt.text, updatedAt: Date.now(),
        metadata: { ...current.metadata, permissionRequest: { ...current.metadata?.permissionRequest as object, version: prompt.version, decisions: prompt.decisions } } });
    }
    const pending = createPending({ invocationId: request.invocationId ?? "", prompt, busy: false, done: false, adopted: true });
    this.pending.set(record.id, pending);
    void this.watch(record.id, pending);
    return pending;
  }

  /** An adopted prompt has no flight to follow. Watch the session until the prompt leaves. */
  private async watch(id: string, pending: Pending): Promise<void> {
    try {
      const missesRequired = Math.max(1, this.deps.transientMissesBeforeClose ?? DEFAULT_TRANSIENT_MISSES_BEFORE_CLOSE);
      let consecutiveMisses = 0;
      while (!pending.done) {
        await this.sleep(500);
        if (pending.busy || pending.done) continue;
        const stillCurrent = await pending.prompt.isCurrent();
        if (pending.busy || pending.done) continue;
        if (stillCurrent) {
          consecutiveMisses = 0;
        } else if (++consecutiveMisses >= missesRequired) {
          this.recordUnstableWithdrawal(pending.prompt.sessionId);
          pending.done = true;
          pending.resolveSettled();
          await this.close(id, "Prompt is no longer present", "closed", null);
          this.logClosed(id, "Prompt is no longer present");
        }
      }
    } catch {
      // A failed check is not evidence that the prompt left. Release the binding; the next pass looks again.
    } finally {
      if (pending.done) pending.resolveSettled();
      if (!pending.busy && this.pending.get(id) === pending) this.pending.delete(id);
    }
  }

  private async settle(id: string, answer: string, sessionOpen: boolean): Promise<never> {
    await this.close(id, answer, "declined", null);
    this.logClosed(id, answer);
    throw new PermissionRequestEndedError(answer, sessionOpen);
  }

  private owns(record: QuestionRecord): boolean {
    const request = permissionRequest(record);
    if (request?.nodeId) return request.nodeId === this.deps.nodeId;
    return Boolean(request?.invocationId && this.deps.localInvocation(request.invocationId));
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? (value => new Promise(resolve => setTimeout(resolve, value))))(ms);
  }

  private async close(id: string, answer: string, state: "closed" | "declined", answeredById?: string | null): Promise<void> {
    const record = this.deps.read(id);
    if (!record) return;
    const now = this.now();
    // Explicit `null` marks an unattended withdrawal (prompt vanished, hook timed out,
    // session ended): never falsely attribute it to the operator or stamp `answeredAt`.
    const attributed = answeredById === null
      ? { answeredById: undefined, answeredAt: undefined }
      : { answeredById: answeredById ?? this.deps.operatorId, answeredAt: now };
    await this.deps.record({ ...record, state, answer, ...attributed,
      nextMoveOwnerId: undefined, closedAt: now, updatedAt: now });
  }
}

function permissionWaitDetail(prompt: ManagedPermissionPrompt): PermissionWaitDetail {
  return {
    ...summarizePermissionBlocker(prompt),
    version: prompt.version,
    sessionId: prompt.sessionId,
    decisions: prompt.decisions,
    ...(prompt.harness ? { harness: prompt.harness } : {}),
  };
}

function permissionRequest(record: QuestionRecord): PermissionRequest | undefined {
  const value = record.metadata?.permissionRequest as Partial<PermissionRequest> | undefined;
  return typeof value?.sessionId === "string" && typeof value.projectRoot === "string" && typeof value.version === "string"
    ? value as PermissionRequest : undefined;
}

function actuationAttempted(record: QuestionRecord): boolean {
  return (record.metadata?.permissionActuation as { status?: string } | undefined)?.status === "attempt";
}

/** The parts of a verdict a record keeps, so the line that closes it can name the rule that asked. */
export function verdictSummary(verdict: PermissionSupervisorVerdict): Record<string, string> {
  return {
    act: verdict.act, reason: verdict.reason, risk: verdict.risk, grant: verdict.grant,
    ...(verdict.rule ? { rule: verdict.rule } : {}), ...(verdict.list ? { list: verdict.list } : {}),
    ...(verdict.ruleScope ? { ruleScope: verdict.ruleScope } : {}),
    ...(verdict.overrides?.length ? { overrides: verdict.overrides.join(", ") } : {}),
    ...(verdict.signal ? { signal: verdict.signal } : {}),
    ...(verdict.signalLine ? { signalLine: verdict.signalLine } : {}),
    ...(verdict.signalSource ? { signalSource: verdict.signalSource } : {}),
    ...(verdict.held ? { held: "true" } : {}),
    ...(verdict.heldBy ? { heldBy: verdict.heldBy } : {}),
    ...(verdict.chain ? { grantedBy: verdict.chain.grantedBy, chain: verdict.chain.path.join(" > ") } : {}),
  };
}

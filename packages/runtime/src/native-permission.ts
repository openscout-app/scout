import { createHash, randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { readClaudePendingToolContext } from "@openscout/agent-sessions";
import { basename, join, relative, isAbsolute, sep } from "node:path";

import type { AgentNotificationView } from "@openscout/protocol";

import type { BrokerPermissionService } from "./broker-permission-service.js";
import {
  claudeTranscriptPathForSession,
  parseClaudeSessionRecord,
  readBoundedClaudeFile,
  readClaudeSessionRecords,
  resolveClaudeSessionRecordsDirectory,
  type ClaudeSessionRecord,
} from "./claude-session-records.js";
import type { ManagedPermissionPrompt, PermissionDecision } from "./managed-permission.js";
import type { JevPermissionClassification } from "./continuation/jev-permission-classifier.js";
import type { PermissionRefusal } from "./permission-refusals.js";
import { isOperatorPromptTool, permissionHold, type PermissionSupervisorVerdict } from "./permission-supervisor.js";

/**
 * Permission requests from native Claude Code sessions: ones the operator
 * started themselves, in any terminal, tmux or as a background session.
 *
 * Claude Code runs a `PermissionRequest` hook while its permission dialog is
 * on screen. The hook (`scout permission-hook claude`) opens a request here
 * and holds it: each held wait returns the moment a decision is made. The
 * hook holds for as long as its installed timeout allows, and opens the
 * request again if the runtime restarts under it. The operator answers it on the board, and
 * the hook hands the decision back to Claude Code. The dialog stays live in
 * the session the whole time: when it is answered there instead, Claude Code
 * records the session as no longer waiting, and the request closes.
 *
 * Nothing here types into a session. A request ends when its session stops
 * waiting, when its session ends, or when its hook stops polling.
 *
 * A headless session (one Scout dispatched, or any `claude --print`) has no
 * dialog. Handing its request back unanswered makes Claude Code refuse the call
 * on its own, and nobody hears of it. Its hook says so (`dialog: "none"`), and
 * the request is then never skipped: it is registered before anything is
 * reviewed, and it ends in an approval by policy or the operator, or in a
 * denial with a reason. A failure is never an approval.
 */

export type NativePermissionAsk = {
  harness: "claude" | "antigravity";
  sessionId: string;
  cwd: string;
  toolName: string;
  toolInput: unknown;
  transcriptPath?: string;
  /** Claude Code's `permission_suggestions` for this dialog, as the hook received them. */
  suggestions?: unknown;
  /**
   * When false (e.g. routine in-workspace Antigravity calls or calls already
   * covered by the harness's own allow rules), short-circuit immediately before
   * running the policy supervisor or writing audit rows so Scout stays out of
   * the way and defers to the harness. Defaults to true.
   */
  escalate?: boolean;
  /**
   * Optional idempotency key for a specific tool call (e.g. toolCall.id).
   * When a hook retries `open()` after a transient disconnect, matching this key
   * reattaches to the active request or returns its buffered decision instead of
   * opening a duplicate card.
   */
  requestKey?: string;
  /**
   * The hook is opening this request again because a restarted runtime no
   * longer knew it. Opened only while the session still waits on its dialog.
   */
  reopen?: boolean;
  /** The session has no dialog to fall back to, so this request must be held or decided. */
  dialog?: "none";
  /** The hook shortened `toolInput` to fit a request. What it cut was never reviewed, so only the operator may approve it. */
  truncated?: boolean;
};

/** The largest request a hook may send. It keeps one call's input from holding up the runtime's event loop. */
export const NATIVE_PERMISSION_BODY_LIMIT_BYTES = 64 * 1024;

export type NativePermissionOpened =
  | { requestId: string }
  | { decision: "allow"; reason: string; grant: string }
  /** A deny rule refused the call. The reason is generic; the rule goes to the record only. */
  | { decision: "deny"; reason: string; grant: string }
  | { skipped: "no_live_session" | "scout_managed" | "no_escalation" | "defer"; allowCacheSeconds?: number };

/** One `addRules` allow entry, in Claude Code's own PermissionUpdate shape. */
export type NativeAllowRuleUpdate = {
  type: "addRules";
  behavior: "allow";
  destination: "localSettings" | "projectSettings" | "userSettings";
  rules: Array<{ toolName: string; ruleContent?: string }>;
};

export type NativePermissionOutcome =
  | { state: "open" }
  | { state: "decided"; decision: "allow" | "deny"; updatedPermissions?: NativeAllowRuleUpdate[];
    /** Why it was denied, for an agent with no dialog. */
    reason?: string }
  /** `unknown`: this runtime holds no such request (it restarted); the hook may open it again. */
  | { state: "ended"; reason: string; unknown?: true };

export class NativePermissionAskError extends Error {}

/** What the agent hears when a rule denies its call. */
export const RULE_DENIED_REASON = "The operator's Scout permission rules deny this call.";
export const OPERATOR_DENIED_REASON = "The operator denied this from Scout.";
export const NO_CARD_REASON = "Scout could not open a request for the operator, so nobody could decide this call.";

function denied(verdict: PermissionSupervisorVerdict): NativePermissionOpened {
  return { decision: "deny", reason: RULE_DENIED_REASON, grant: verdict.grant };
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; settled: boolean };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const box = { settled: false } as Deferred<T>;
  box.promise = new Promise<T>((done) => { resolve = done; });
  box.resolve = (value) => { if (!box.settled) { box.settled = true; resolve(value); } };
  return box;
}

/** A decision Scout made itself for a held request: a policy verdict, or a failure to ask the operator. */
type OwnDecision = {
  verdict?: PermissionSupervisorVerdict;
  telemetry?: SupervisorTelemetry;
  reason?: string;
};
type SupervisorTelemetry = { classifier?: JevPermissionClassification; classifierFallback?: string };
type Judged =
  | { allow: PermissionSupervisorVerdict; telemetry?: SupervisorTelemetry }
  | { held?: PermissionSupervisorVerdict; delayMs?: number; autoApplyVerdict?: PermissionSupervisorVerdict; classifier?: JevPermissionClassification };

type Live = {
  id: string;
  requestKey: string | null;
  /** Set when the session has no dialog. */
  held?: { ask: NativePermissionAsk; own?: OwnDecision };
  /** Null when a session with no dialog has no registry record. */
  pid: number | null;
  procStart: string | null;
  sessionId: string;
  file: string;
  sawWaiting: boolean;
  decision: Deferred<PermissionDecision>;
  /** Project-scoped persistent allow rules (`localSettings` / `projectSettings`); sent back only on `"project"`. */
  projectAlways: NativeAllowRuleUpdate[];
  /** User-wide persistent allow rules (`userSettings`); sent back only on explicit `"user"`. */
  userAlways: NativeAllowRuleUpdate[];
  /** Announces the card; set once it is raised. */
  notify?: () => void;
  delivered: Deferred<void>;
  ended: Deferred<string>;
  lease: ReturnType<typeof setTimeout> | null;
};

function sessionIdentity(record: ClaudeSessionRecord): Pick<Live, "pid" | "procStart" | "file" | "sawWaiting"> {
  return { pid: record.pid, procStart: record.procStart, file: basename(record.recordPath), sawWaiting: record.status === "waiting" };
}

function newLive(input: { id: string; requestKey: string | null; sessionId: string; record: ClaudeSessionRecord | null }): Live {
  return {
    id: input.id, requestKey: input.requestKey, sessionId: input.sessionId,
    ...(input.record ? sessionIdentity(input.record) : { pid: null, procStart: null, file: "", sawWaiting: false }),
    decision: deferred(), projectAlways: [], userAlways: [], delivered: deferred(), ended: deferred(), lease: null,
  };
}

/** The operator is asked although the policy had an answer: the policy's provenance stays, its approval does not. */
function holdFor(verdict: PermissionSupervisorVerdict | undefined, heldBy: NonNullable<PermissionSupervisorVerdict["heldBy"]>, reason: string): PermissionSupervisorVerdict {
  const { level: _level, ...kept } = verdict ?? { risk: "unknown" as const, grant: "default" };
  return { ...kept, act: "notify", heldBy, reason };
}

type DecidedOutcome = Extract<NativePermissionOutcome, { state: "decided" }>;
type BufferedDecision = { outcome: DecidedOutcome; expiresAt: number; requestKey: string | null };

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const MAX_TEXT = 2_000;
/** How long a hook may go between polls before its request is taken as abandoned. */
export const NATIVE_PERMISSION_LEASE_MS = 20_000;
/** The longest one poll is held open. */
export const NATIVE_PERMISSION_MAX_WAIT_MS = 10_000;
/** How long a decision waits for its hook to take it before it counts as undelivered. */
export const NATIVE_PERMISSION_DELIVERY_TIMEOUT_MS = 12_000;
/**
 * How long a delivered decision stays replayable for a reconnecting hook whose
 * poll response dropped on the wire (`MAX_WAIT + 90s`).
 */
export const PRE_RESOLVED_DECISION_TTL_MS = NATIVE_PERMISSION_MAX_WAIT_MS + 90_000;
const MAX_BUFFERED_DECISIONS = 256;

export type NativePermissionDeps = {
  permissions: Pick<BrokerPermissionService, "raise" | "withdraw"> & {
    isSessionFlapTripped?: (sessionId: string) => boolean;
  };
  /** Claude Code's session registry (`~/.claude/sessions`). */
  directory?: string;
  readRecords?: () => Promise<ClaudeSessionRecord[]>;
  readRecord?: (file: string) => Promise<ClaudeSessionRecord | null>;
  /** Watches the registry directory; calls back with a changed file's name. Returns the unwatch function. */
  watch?: (directory: string, onChange: (file: string) => void) => () => void;
  /** Whether Scout launched this session itself; those already raise requests of their own. */
  launchedByScout?: (record: ClaudeSessionRecord) => Promise<boolean>;
  /** Optional policy supervisor: evaluates calls without applying side effects. */
  supervisor?: (ask: NativePermissionAsk) => PermissionSupervisorVerdict;
  /** Pure side-effect-free re-check used before a delayed countdown auto-applies. */
  recheckAutoAllow?: (ask: NativePermissionAsk) => boolean;
  /**
   * Optional grace-window & System-1 classifier gate for calls the supervisor
   * would auto-continue. Explicit allow rules and already-seen safe shapes stay
   * instant; novel or unknown shapes can route through Jev and/or wait a short
   * countdown before auto-applying unless the operator holds or denies.
   */
  reviewAutoContinue?: (
    ask: NativePermissionAsk,
    verdict: PermissionSupervisorVerdict,
  ) => Promise<{
    mode: "allow_now" | "delay" | "hold";
    delayMs?: number;
    classifier?: JevPermissionClassification;
    classifierFallback?: string;
  }>;
  /** Called only when Scout actually returns an immediate allow or deny to the hook. */
  onSupervisorDecision?: (
    ask: NativePermissionAsk,
    verdict: PermissionSupervisorVerdict,
    telemetry?: SupervisorTelemetry,
  ) => void;
  /** Called once when a session with no dialog is told no, whoever decided it. */
  onRefused?: (refusal: PermissionRefusal) => void;
  /** Ids for requests registered before they are reviewed. */
  createId?: () => string;
  /** Optional fast-path allow-cache TTL (seconds) returned when no escalation and no policy applies. */
  allowCacheSeconds?: (ask: NativePermissionAsk) => number | undefined;
  notify?: (input: { requestId: string; prompt: ManagedPermissionPrompt; actorId: string; view: AgentNotificationView }) => void;
  /** Passive notification for native operator questions (never raises an Allow/Deny permission card). */
  notifyQuestion?: (input: { itemId: string; ask: NativePermissionAsk; actorId: string; view: AgentNotificationView }) => void;
  leaseMs?: number;
  deliveryTimeoutMs?: number;
  preResolvedTtlMs?: number;
  now?: () => number;
};

export class NativePermissionRequests {
  private readonly live = new Map<string, Live>();
  private readonly liveByKey = new Map<string, Live>();
  private readonly openingByKey = new Map<string, Promise<NativePermissionOpened>>();
  private readonly preResolved = new Map<string, BufferedDecision>();
  private readonly preResolvedByKey = new Map<string, { requestId: string; outcome: DecidedOutcome; expiresAt: number }>();
  private unwatch: (() => void) | null = null;
  private readonly directory: string;

  constructor(private readonly deps: NativePermissionDeps) {
    this.directory = deps.directory ?? resolveClaudeSessionRecordsDirectory();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private pruneBufferedDecisions(): void {
    const current = this.now();
    for (const [id, entry] of this.preResolved) {
      if (entry.expiresAt <= current) {
        this.preResolved.delete(id);
        if (entry.requestKey && this.preResolvedByKey.get(entry.requestKey)?.requestId === id) {
          this.preResolvedByKey.delete(entry.requestKey);
        }
      }
    }
    for (const [key, entry] of this.preResolvedByKey) {
      if (entry.expiresAt <= current) this.preResolvedByKey.delete(key);
    }
  }

  private rememberDelivered(live: Live, outcome: DecidedOutcome): void {
    this.pruneBufferedDecisions();
    const ttlMs = this.deps.preResolvedTtlMs ?? PRE_RESOLVED_DECISION_TTL_MS;
    if (ttlMs <= 0) return;
    const expiresAt = this.now() + ttlMs;
    if (this.preResolved.size >= MAX_BUFFERED_DECISIONS) {
      const oldest = this.preResolved.keys().next().value;
      if (oldest !== undefined) {
        const dropped = this.preResolved.get(oldest);
        this.preResolved.delete(oldest);
        if (dropped?.requestKey && this.preResolvedByKey.get(dropped.requestKey)?.requestId === oldest) {
          this.preResolvedByKey.delete(dropped.requestKey);
        }
      }
    }
    this.preResolved.set(live.id, { outcome, expiresAt, requestKey: live.requestKey });
    if (live.requestKey) {
      this.preResolvedByKey.set(live.requestKey, { requestId: live.id, outcome, expiresAt });
    }
  }

  private clearBuffered(requestId: string, requestKey: string | null): void {
    this.preResolved.delete(requestId);
    if (requestKey && this.preResolvedByKey.get(requestKey)?.requestId === requestId) {
      this.preResolvedByKey.delete(requestKey);
    }
  }

  private formatDecision(live: Live, decision: PermissionDecision): DecidedOutcome {
    if (decision === "deny") {
      return { state: "decided", decision: "deny", ...(live.held ? { reason: live.held.own?.reason ?? OPERATOR_DENIED_REASON } : {}) };
    }
    if (decision === "project" && live.projectAlways.length) {
      return { state: "decided", decision: "allow", updatedPermissions: live.projectAlways };
    }
    if (decision === "user" && live.userAlways.length) {
      return { state: "decided", decision: "allow", updatedPermissions: live.userAlways };
    }
    return { state: "decided", decision: "allow" };
  }

  private normalizeRequestKey(ask: NativePermissionAsk): string | null {
    const raw = typeof ask.requestKey === "string" ? ask.requestKey.trim() : "";
    if (!raw || raw.length > 200) return null;
    return `${ask.harness}:${ask.sessionId}:${raw}`;
  }

  /** The watcher's verdict. One that throws never approves: the call goes to the operator. */
  private verdictFor(ask: NativePermissionAsk): PermissionSupervisorVerdict | undefined {
    try {
      return this.deps.supervisor?.(ask);
    } catch {
      return { act: "notify", reason: "watcher error", risk: "unknown", grant: "error" };
    }
  }

  /** The hook saw a permission dialog: open a request for it, unless Scout already handles or auto-allows it. */
  async open(ask: NativePermissionAsk): Promise<NativePermissionOpened> {
    validateAsk(ask);
    this.pruneBufferedDecisions();

    if (ask.escalate === false) {
      const allowCacheSeconds = this.deps.allowCacheSeconds?.(ask);
      return allowCacheSeconds && Number.isFinite(allowCacheSeconds) && allowCacheSeconds > 0
        ? { skipped: "no_escalation", allowCacheSeconds }
        : { skipped: "no_escalation" };
    }

    const requestKey = this.normalizeRequestKey(ask);
    if (requestKey) {
      const existing = this.liveByKey.get(requestKey);
      if (existing && !existing.ended.settled) {
        this.renew(existing);
        return { requestId: existing.id };
      }
      const buffered = this.preResolvedByKey.get(requestKey);
      if (buffered && buffered.expiresAt > this.now()) {
        return { requestId: buffered.requestId };
      }
      const inFlight = this.openingByKey.get(requestKey);
      if (inFlight) return inFlight;
    }

    if (ask.dialog === "none") return this.openHeld(ask, requestKey);

    const execute = async (): Promise<NativePermissionOpened> => {
      if (ask.harness === "antigravity") {
        // Interactive questions and plan/artifact feedback prompts are never
        // permission requests: notify Scout passively without running policy
        // auto-approval or raising an Allow/Deny card.
        if (isOperatorPromptTool(ask.toolName, ask.toolInput)) {
          const itemId = createHash("sha256")
            .update(JSON.stringify([ask.harness, ask.sessionId, ask.requestKey ?? ask.toolName, ask.toolInput ?? null]))
            .digest("hex")
            .slice(0, 24);
          this.deps.notifyQuestion?.({
            itemId: `native-question-${itemId}`,
            ask,
            actorId: `native:${ask.harness}:${ask.sessionId}`,
            view: nativePermissionView(ask),
          });
          return { skipped: "defer" };
        }
        // Even older hooks that set escalate:true only observed PreToolUse.
        // The harness has yet to decide whether permission is needed.
        return { skipped: "defer" };
      }

      const records = (await (this.deps.readRecords ?? (() => readClaudeSessionRecords({ directory: this.directory })))())
        .filter((record) => record.sessionId === ask.sessionId);
      const record = records.find((candidate) => candidate.status === "waiting")
        ?? records.sort((a, b) => (b.statusUpdatedAt ?? 0) - (a.statusUpdatedAt ?? 0))[0];
      if (!record) return { skipped: "no_live_session" };
      // A reopen after a restart is for a dialog still on screen, never one answered meanwhile.
      if (ask.reopen && record.status !== "waiting") return { skipped: "no_live_session" };
      if (await (this.deps.launchedByScout ?? (async () => false))(record)) return { skipped: "scout_managed" };

      const claudeVerdict = this.verdictFor(ask);
      // Explicit Scout denies always apply, even during flap-breaker cooldown.
      if (claudeVerdict?.act === "deny") {
        this.deps.onSupervisorDecision?.(ask, claudeVerdict);
        return denied(claudeVerdict);
      }

      // If this session's flap breaker is tripped, defer back to the terminal
      // BEFORE applying supervisor auto-approval or raising a new card.
      if (this.deps.permissions.isSessionFlapTripped?.(ask.sessionId)) {
        return { skipped: "defer" };
      }

      const judged: Judged = claudeVerdict?.act === "continue" ? await this.reviewContinue(ask, claudeVerdict) : {};
      if ("allow" in judged) {
        this.deps.onSupervisorDecision?.(ask, judged.allow, judged.telemetry);
        return { decision: "allow", reason: judged.allow.reason, grant: judged.allow.grant };
      }
      const live = newLive({ id: "", requestKey, sessionId: ask.sessionId, record });
      await this.raiseCard(ask, live, record, judged, claudeVerdict);
      this.live.set(live.id, live);
      if (requestKey) this.liveByKey.set(requestKey, live);
      this.renew(live);
      this.watchRegistry();
      if (!judged.delayMs) live.notify?.();
      return { requestId: live.id };
    };

    if (!requestKey) return execute();
    const pendingOpen = execute().finally(() => {
      if (this.openingByKey.get(requestKey) === pendingOpen) {
        this.openingByKey.delete(requestKey);
      }
    });
    this.openingByKey.set(requestKey, pendingOpen);
    return pendingOpen;
  }

  /** What the reviewer makes of a call the policy would let through. */
  private async reviewContinue(ask: NativePermissionAsk, verdict: PermissionSupervisorVerdict): Promise<Judged> {
    let review: Awaited<ReturnType<NonNullable<NativePermissionDeps["reviewAutoContinue"]>>>;
    try {
      review = this.deps.reviewAutoContinue ? await this.deps.reviewAutoContinue(ask, verdict) : { mode: "allow_now" };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (ask.dialog === "none") {
        console.warn(`[openscout-runtime] permission auto-continue review failed; holding the call for the operator: ${detail}`);
        return { held: holdFor(verdict, "reviewer", "The reviewer failed, so automatic approval is paused for your review.") };
      }
      console.warn(`[openscout-runtime] permission auto-continue review failed; proceeding normally: ${detail}`);
      review = { mode: "allow_now", classifierFallback: "review_error" };
    }
    if (review.mode === "allow_now") {
      const telemetry = review.classifier || review.classifierFallback
        ? {
          ...(review.classifier ? { classifier: review.classifier } : {}),
          ...(review.classifierFallback ? { classifierFallback: review.classifierFallback } : {}),
        }
        : undefined;
      return { allow: verdict, ...(telemetry ? { telemetry } : {}) };
    }
    const classifier = review.classifier ? { classifier: review.classifier } : {};
    if (review.mode === "hold") {
      // Keep the policy provenance, but report the decision that reached the operator.
      // Never copy model-generated text into the audit reason or notification.
      return { held: holdFor(verdict, "reviewer", "The classifier paused automatic approval for your review."), ...classifier };
    }
    return review.delayMs && Number.isFinite(review.delayMs) && Math.round(review.delayMs) > 0
      ? { delayMs: review.delayMs, autoApplyVerdict: verdict, ...classifier }
      : classifier;
  }

  /**
   * A request from a session with no dialog. The hook gets its id at once and
   * holds it, so a slow reviewer or a busy runtime cannot make it give up; the
   * review runs behind it and settles the same request.
   */
  private openHeld(ask: NativePermissionAsk, requestKey: string | null): NativePermissionOpened {
    const id = this.deps.createId?.() ?? `permission-${randomUUID()}`;
    const live = newLive({ id, requestKey, sessionId: ask.sessionId, record: null });
    live.held = { ask };
    this.live.set(id, live);
    if (requestKey) this.liveByKey.set(requestKey, live);
    this.renew(live);
    void this.reviewHeld(ask, live).catch((error) => {
      console.warn(`[openscout-runtime] could not open permission request ${id}: ${error instanceof Error ? error.message : String(error)}`);
      this.decideHeld(live, "deny", { reason: NO_CARD_REASON });
    });
    return { requestId: id };
  }

  private async reviewHeld(ask: NativePermissionAsk, live: Live): Promise<void> {
    const verdict = this.verdictFor(ask);
    if (verdict?.act === "deny") return this.decideHeld(live, "deny", { verdict, reason: RULE_DENIED_REASON });
    let judged: Judged = {};
    if (ask.truncated) {
      judged = { held: holdFor(verdict, "size", "The call is too long for Scout to review in full. Check it in the session before you allow it.") };
    } else if (this.deps.permissions.isSessionFlapTripped?.(ask.sessionId)) {
      judged = { held: holdFor(verdict, "breaker", "Several requests from this session closed without an answer, so automatic approval is paused.") };
    } else if (verdict?.act === "continue") {
      judged = await this.reviewContinue(ask, verdict);
    }
    if ("allow" in judged) {
      return this.decideHeld(live, "once", { verdict: judged.allow, ...(judged.telemetry ? { telemetry: judged.telemetry } : {}) });
    }
    // The hook's poll shows the session is there. Its registry record only adds a way to see it end.
    const records = await (this.deps.readRecords ?? (() => readClaudeSessionRecords({ directory: this.directory })))().catch(() => []);
    const record = records.filter((entry) => entry.sessionId === ask.sessionId)
      .sort((a, b) => (b.statusUpdatedAt ?? 0) - (a.statusUpdatedAt ?? 0))[0] ?? null;
    if (live.ended.settled) return;
    if (record) Object.assign(live, sessionIdentity(record));
    await this.raiseCard(ask, live, record, judged, verdict);
    if (live.ended.settled) {
      // The hook went away while the card was being written.
      await this.deps.permissions.withdraw(live.id, await live.ended.promise);
      return;
    }
    this.watchRegistry();
    if (!judged.delayMs) live.notify?.();
  }

  private decideHeld(live: Live, decision: PermissionDecision, own: OwnDecision): void {
    if (!live.held || live.ended.settled || live.decision.settled) return;
    live.held.own = own;
    live.decision.resolve(decision);
  }

  /** Reports a held request's outcome once, when the hook takes it. */
  private reportHeld(live: Live, outcome: DecidedOutcome): void {
    if (!live.held) return;
    const { ask, own } = live.held;
    if (own?.verdict) this.deps.onSupervisorDecision?.(ask, own.verdict, own.telemetry);
    if (outcome.decision !== "deny") return;
    const display = nativePermissionDisplay(ask);
    this.deps.onRefused?.({
      harness: ask.harness, sessionId: ask.sessionId, cwd: ask.cwd, tool: ask.toolName,
      command: display.command ?? display.target ?? null,
      refusedBy: !own ? "operator" : own.verdict ? "rule" : "scout",
      reason: outcome.reason ?? OPERATOR_DENIED_REASON,
      ...(own?.verdict ? { detail: own.verdict.reason } : {}),
      requestId: live.id, at: this.now(),
    });
  }

  /** Puts a call in front of the operator. Sets `live.id` and what announces the card. */
  private async raiseCard(
    ask: NativePermissionAsk,
    live: Live,
    record: ClaudeSessionRecord | null,
    judged: Exclude<Judged, { allow: unknown }>,
    policyVerdict: PermissionSupervisorVerdict | undefined,
  ): Promise<void> {
    const allAlways = nativeAllowRuleUpdates(ask.suggestions);
    const projectAlways = allAlways.filter((entry) => entry.destination === "localSettings" || entry.destination === "projectSettings");
    const userAlways = allAlways.filter((entry) => entry.destination === "userSettings");
    live.projectAlways = projectAlways;
    live.userAlways = userAlways;
    // Separate scopes explicitly: "project" writes only project/local settings,
    // while "user" is a distinct explicit decision for ~/.claude/settings.json.
    const decisions: PermissionDecision[] = [
      "once",
      ...(projectAlways.length ? ["project" as const] : []),
      ...(userAlways.length ? ["user" as const] : []),
      "deny",
    ];
    const decisionLabels: Partial<Record<PermissionDecision, string>> = {
      ...(projectAlways.length ? { project: "Save project rule" } : {}),
      ...(userAlways.length ? { user: "Save to user settings" } : {}),
    };
    const prompt: ManagedPermissionPrompt = {
      sessionId: ask.sessionId,
      projectRoot: ask.cwd,
      text: describeNativePermission(ask),
      version: createHash("sha256").update(JSON.stringify([ask.sessionId, live.pid, ask.toolName, ask.toolInput ?? null,
        live.held ? live.id : live.requestKey ?? randomUUID()])).digest("hex"),
      decisions,
      ...(Object.keys(decisionLabels).length ? { decisionLabels } : {}),
      isCurrent: async () => !live.ended.settled,
      answer: (decision) => this.deliver(live, decision),
    };
    const context = await nativePermissionContext(ask, { cwd: record?.cwd ?? null }).catch((error) => {
      // The transcript only adds the session's own words. Without a dialog, losing them must not lose the card.
      if (!live.held) throw error;
      return null;
    });
    const actorId = `native:${ask.harness}:${ask.sessionId}`;
    const view = nativePermissionView(ask, context?.text);
    const verdict = judged.held ?? policyVerdict;
    // With no dialog, the card is the only place that can say why the session stopped.
    const why = judged.held?.reason ?? (live.held ? permissionHold(verdict).reason : null);
    if (why) {
      if (view.view === "turn.approve.command" || view.view === "turn.approve.tool") {
        view.why = [why, view.why].filter(Boolean).join(" ");
      } else if (view.view === "turn.approve.edit") {
        view.summary = [why, view.summary].filter(Boolean).join(" ");
      }
    }
    prompt.view = view;
    const notify = () => this.deps.notify?.({ requestId: live.id, prompt, actorId, view });
    live.notify = notify;
    const id = await this.deps.permissions.raise({
      ...(live.held ? { id: live.id, duringCooldown: true } : {}),
      prompt, actorId, ...(verdict ? { verdict } : {}),
      ...(judged.delayMs ? {
        autoApplyDelayMs: judged.delayMs,
        onAutoApplyRevoked: notify,
        autoApplyVerdict: judged.autoApplyVerdict,
        canAutoApply: () => this.deps.recheckAutoAllow
          ? this.deps.recheckAutoAllow(ask)
          : (this.deps.supervisor ? this.deps.supervisor(ask).act === "continue" : true),
      } : {}),
      ...(judged.classifier ? { classifier: judged.classifier } : {}),
      native: { context, harness: ask.harness, ...(live.pid !== null ? { pid: live.pid } : {}), tool: ask.toolName, display: nativePermissionDisplay(ask),
        ...(projectAlways.length ? { alwaysRules: nativeAllowRuleLabels(projectAlways), rulePreview: nativeRulePreview(projectAlways) } : {}),
        ...(userAlways.length ? { userSettingsRules: nativeAllowRuleLabels(userAlways), userRulePreview: nativeRulePreview(userAlways) } : {}),
        ...(record?.jobId ? { jobId: record.jobId } : {}) },
    });
    live.id = id;
  }

  /** Hands the operator's decision to the hook. Throws when the hook does not take it. */
  private async deliver(live: Live, decision: PermissionDecision): Promise<void> {
    if (live.ended.settled) throw new Error("The session no longer waits on this request.");
    this.pauseLease(live);
    live.decision.resolve(decision);
    let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
    let taken: boolean;
    try {
      taken = await Promise.race([
        live.delivered.promise.then(() => true),
        live.ended.promise.then(() => false),
        new Promise<boolean>((resolve) => {
          deliveryTimer = setTimeout(() => resolve(false), this.deps.deliveryTimeoutMs ?? NATIVE_PERMISSION_DELIVERY_TIMEOUT_MS);
        }),
      ]);
    } finally {
      // A delivered answer must not hold the delivery timer for its full delay.
      if (deliveryTimer) clearTimeout(deliveryTimer);
    }
    if (taken) return;
    // Once delivery timed out and we told the caller it failed, end the
    // live waiter so a late poll can never execute an already-failed decision.
    if (!live.ended.settled && !live.delivered.settled) {
      this.clearBuffered(live.id, live.requestKey);
      live.ended.resolve("Decision delivery timed out before the hook polled.");
      this.forget(live);
    }
    // With no dialog there is nothing to answer in the session; a hook that is still there opens the request again.
    throw new Error(`The session's hook did not take the decision. ${live.held ? "If the session still waits, Scout asks again." : "Answer it in the session."}`);
  }

  /**
   * The hook's poll: the decision once there is one, the end once the session
   * stops waiting, otherwise open after `waitMs`. Each poll renews the lease.
   */
  async wait(requestId: string, waitMs: number): Promise<NativePermissionOutcome> {
    this.pruneBufferedDecisions();
    const live = this.live.get(requestId);
    if (!live) {
      const buffered = this.preResolved.get(requestId);
      if (buffered && buffered.expiresAt > this.now()) {
        return buffered.outcome;
      }
      return { state: "ended", reason: "Nothing waits on this request.", unknown: true };
    }
    this.renew(live);
    const ms = Math.max(0, Math.min(NATIVE_PERMISSION_MAX_WAIT_MS, Math.floor(waitMs)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        live.decision.promise,
        live.ended.promise,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // An end wins over a decision not yet taken: the session already moved on, so it is never delivered late.
    if (live.ended.settled) return { state: "ended", reason: await live.ended.promise };
    if (live.decision.settled) {
      const outcome = this.formatDecision(live, await live.decision.promise);
      const first = !live.delivered.settled;
      this.rememberDelivered(live, outcome);
      live.delivered.resolve();
      this.forget(live);
      if (first) this.reportHeld(live, outcome);
      return outcome;
    }
    this.renew(live);
    return { state: "open" };
  }

  /** Open requests and their sessions, for diagnostics and tests. */
  pending(): Array<{ requestId: string; sessionId: string; pid: number | null }> {
    return [...this.live.values()].map((live) => ({ requestId: live.id, sessionId: live.sessionId, pid: live.pid }));
  }

  /** True while a live native permission request is awaiting an answer for `sessionId`. */
  hasPendingForSession(sessionId: string): boolean {
    if (!sessionId) return false;
    for (const live of this.live.values()) {
      if (live.sessionId === sessionId && !live.ended.settled && !live.delivered.settled) return true;
    }
    return false;
  }

  /** A registry file changed: end each request whose session stopped waiting or went away. */
  async registryChanged(file: string): Promise<void> {
    const watching = [...this.live.values()].filter((live) => live.file === file);
    if (watching.length === 0) return;
    const record = await (this.deps.readRecord ?? ((name: string) => readRegistryRecord(this.directory, name)))(file).catch(() => undefined);
    if (record === undefined) return;
    for (const live of watching) {
      if (!record || record.pid !== live.pid || record.sessionId !== live.sessionId || (live.procStart && record.procStart !== live.procStart)) {
        await this.end(live, "The session ended.");
      } else if (record.status === "waiting") {
        live.sawWaiting = true;
      } else if (live.sawWaiting && !live.held) {
        await this.end(live, "Answered in the session.");
      }
    }
  }

  /** Stops watching and ends every open request, as the runtime shuts down. */
  async close(): Promise<void> {
    for (const live of [...this.live.values()]) await this.end(live, "The runtime stopped.");
    this.preResolved.clear();
    this.preResolvedByKey.clear();
    this.liveByKey.clear();
    this.stopWatching();
  }

  private pauseLease(live: Live): void {
    if (live.lease) clearTimeout(live.lease);
    live.lease = null;
  }

  private renew(live: Live): void {
    if (live.decision.settled || live.ended.settled) return;
    if (live.lease) clearTimeout(live.lease);
    live.lease = setTimeout(() => { void this.end(live, "Permission hook lease expired before a decision."); }, this.deps.leaseMs ?? NATIVE_PERMISSION_LEASE_MS);
    live.lease.unref?.();
  }

  private async end(live: Live, reason: string): Promise<void> {
    if (live.ended.settled || live.delivered.settled) return;
    this.clearBuffered(live.id, live.requestKey);
    live.ended.resolve(reason);
    this.forget(live);
    await this.deps.permissions.withdraw(live.id, reason).catch(() => undefined);
  }

  private forget(live: Live): void {
    if (live.lease) clearTimeout(live.lease);
    live.lease = null;
    if (live.requestKey && this.liveByKey.get(live.requestKey) === live) {
      this.liveByKey.delete(live.requestKey);
    }
    // A request the hook is still polling stays readable until its end is taken.
    setTimeout(() => {
      if (this.live.get(live.id) === live) this.live.delete(live.id);
      if (this.live.size === 0) this.stopWatching();
    }, 1_000).unref?.();
  }

  private watchRegistry(): void {
    if (this.unwatch) return;
    const start = this.deps.watch ?? watchDirectory;
    try {
      this.unwatch = start(this.directory, (file) => { void this.registryChanged(file); });
    } catch {
      // No watcher: requests still end by their lease, a decision, or the hook going away.
      this.unwatch = null;
    }
  }

  private stopWatching(): void {
    this.unwatch?.();
    this.unwatch = null;
  }
}

function watchDirectory(directory: string, onChange: (file: string) => void): () => void {
  const watcher = watch(directory, { persistent: false }, (_event, name) => {
    if (typeof name === "string" && /^\d+\.json$/u.test(name)) onChange(name);
  });
  return () => watcher.close();
}

/** Null when the file is gone or no longer a session record; it throws only on a failed read. */
async function readRegistryRecord(directory: string, file: string): Promise<ClaudeSessionRecord | null> {
  const path = join(directory, file);
  const raw = await readBoundedClaudeFile(path);
  return raw ? parseClaudeSessionRecord(raw, path) : null;
}

function validateAsk(ask: NativePermissionAsk): void {
  if (ask?.harness !== "claude" && ask?.harness !== "antigravity") {
    throw new NativePermissionAskError("harness must be claude or antigravity");
  }
  if (typeof ask.sessionId !== "string" || !SESSION_ID.test(ask.sessionId)) throw new NativePermissionAskError("sessionId is required");
  if (typeof ask.cwd !== "string" || !ask.cwd.startsWith("/") || ask.cwd.length > 4096) throw new NativePermissionAskError("cwd must be an absolute path");
  if (typeof ask.toolName !== "string" || !ask.toolName.trim() || ask.toolName.length > 200) throw new NativePermissionAskError("toolName is required");
}

const PERSISTENT_DESTINATIONS = new Set(["localSettings", "projectSettings", "userSettings"]);
const MAX_RULE_UPDATES = 4;
const MAX_RULES = 8;

/**
 * The "don't ask again" rules among Claude Code's suggestions: `addRules`
 * allow entries that persist to a settings file. Everything else is dropped:
 * mode changes (one can carry bypassPermissions), deny and ask rules,
 * directory grants and session-only entries. What is kept is rebuilt from
 * known fields, so nothing unchecked is ever handed back to Claude Code.
 */
export function nativeAllowRuleUpdates(suggestions: unknown): NativeAllowRuleUpdate[] {
  if (!Array.isArray(suggestions)) return [];
  const kept: NativeAllowRuleUpdate[] = [];
  for (const entry of suggestions.slice(0, 16)) {
    if (!entry || typeof entry !== "object") continue;
    const { type, behavior, destination, rules } = entry as Record<string, unknown>;
    if (type !== "addRules" || behavior !== "allow" || typeof destination !== "string" || !PERSISTENT_DESTINATIONS.has(destination) || !Array.isArray(rules)) continue;
    const clean: NativeAllowRuleUpdate["rules"] = [];
    for (const rule of rules.slice(0, MAX_RULES)) {
      const { toolName, ruleContent } = (rule && typeof rule === "object" ? rule : {}) as Record<string, unknown>;
      if (typeof toolName !== "string" || !toolName.trim() || toolName.length > 200) continue;
      if (ruleContent !== undefined && (typeof ruleContent !== "string" || ruleContent.length > MAX_TEXT)) continue;
      clean.push(typeof ruleContent === "string" ? { toolName, ruleContent } : { toolName });
    }
    if (clean.length) kept.push({ type: "addRules", behavior: "allow", destination: destination as NativeAllowRuleUpdate["destination"], rules: clean });
    if (kept.length >= MAX_RULE_UPDATES) break;
  }
  return kept;
}

/** Read-only preview derived from the same retained update returned to the harness. */
function nativeRulePreview(updates: readonly NativeAllowRuleUpdate[]): string[] {
  const destinations = { userSettings: "All projects for this user", projectSettings: "Shared project settings", localSettings: "Local project settings" };
  return updates.flatMap(update => update.rules.map(rule => {
    const matcher = rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
    return `${destinations[update.destination]} · ${matcher}`;
  }));
}

/** The kept rules as Claude Code writes them in settings: `Bash(npm test:*)`, or a bare tool name. */
export function nativeAllowRuleLabels(updates: readonly NativeAllowRuleUpdate[]): string[] {
  return updates.flatMap((update) => update.rules.map((rule) => clip(rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName, 300)));
}

function clip(value: string, max: number): string {
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function field(input: unknown, key: string): string | null {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * What a native permission asks, in parts a surface can lay out: the action
 * as one line, and the command, target, questions or input fields under it.
 * Every part is bounded. Stored on the request as `native.display`; the
 * request's summary is the same thing as plain text.
 */
export type NativePermissionDisplay = {
  /** What the session wants to do, as a short sentence: "Run a command", "Edit a file". */
  action: string;
  /** Bash: the command it wants to run. */
  command?: string;
  /** What the action names: a file, a page, a search. */
  target?: string;
  /** The session's own words on why: a command's description. */
  note?: string;
  /** AskUserQuestion: the questions it wants to put to the operator, with their offered answers. */
  questions?: NativePermissionQuestion[];
  /** Any other tool: its input, one line per field. */
  fields?: Array<{ key: string; value: string }>;
};

export type NativePermissionQuestion = {
  header?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
};

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 8;
const MAX_FIELDS = 8;

function questionsOf(input: unknown): NativePermissionQuestion[] {
  let raw = input && typeof input === "object" ? (input as Record<string, unknown>).questions : undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try { raw = JSON.parse(trimmed); } catch { /* leave as string */ }
    }
  }
  if (!Array.isArray(raw)) {
    const single = field(input, "question");
    return single ? [{ question: clip(single, 500), options: [] }] : [];
  }
  const questions: NativePermissionQuestion[] = [];
  for (const entry of raw.slice(0, MAX_QUESTIONS)) {
    const question = field(entry, "question");
    if (!question) continue;
    const header = field(entry, "header");
    const options = (Array.isArray((entry as Record<string, unknown>).options) ? (entry as Record<string, unknown>).options as unknown[] : [])
      .slice(0, MAX_OPTIONS)
      .map((option) => {
        if (typeof option === "string" && option.trim()) {
          return { label: clip(option, 80) };
        }
        const label = field(option, "label");
        const description = field(option, "description");
        return label ? { label: clip(label, 80), ...(description ? { description: clip(description, 240) } : {}) } : null;
      })
      .filter((option): option is { label: string; description?: string } => option !== null);
    questions.push({ ...(header ? { header: clip(header, 40) } : {}), question: clip(question, 500), options });
  }
  return questions;
}

function fieldValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim() ? clip(value.replace(/\s+/gu, " "), 200) : null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const json = JSON.stringify(value);
    return json && json !== "{}" && json !== "[]" ? clip(json, 200) : null;
  } catch {
    return null;
  }
}

function fieldsOf(input: unknown): Array<{ key: string; value: string }> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const fields: Array<{ key: string; value: string }> = [];
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (fields.length >= MAX_FIELDS) break;
    const value = fieldValue(raw);
    if (value) fields.push({ key: clip(key, 60), value });
  }
  return fields;
}

/** `mcp__scout__ask` reads as "ask from scout". */
function toolLabel(toolName: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  return mcp ? `${mcp[2]} from ${mcp[1]}` : toolName;
}

/** What a native permission asks, laid out (`NativePermissionDisplay`). */
export function nativePermissionDisplay(ask: Pick<NativePermissionAsk, "toolName" | "toolInput">): NativePermissionDisplay {
  const input = ask.toolInput;
  const target = (key: string) => {
    const value = field(input, key);
    return value ? { target: clip(value, 600) } : {};
  };
  switch (ask.toolName) {
    case "Bash":
    case "run_command": {
      const description = field(input, "description") ?? field(input, "toolSummary");
      const cmd = field(input, "command") ?? field(input, "CommandLine");
      return { action: "Run a command", command: clip(cmd ?? "(no command)", MAX_TEXT), ...(description ? { note: clip(description, 400) } : {}) };
    }
    case "Edit":
    case "MultiEdit":
    case "edit_file":
      return { action: "Edit a file", ...(field(input, "file_path") ? target("file_path") : target("Path")) };
    case "Write":
    case "write_file":
      return { action: "Write a file", ...(field(input, "file_path") ? target("file_path") : target("Path")) };
    case "NotebookEdit":
      return { action: "Edit a notebook", ...target("notebook_path") };
    case "WebFetch":
    case "read_url_content":
    case "open_browser_url":
      return { action: "Fetch a page", ...(field(input, "url") ? target("url") : target("Url")) };
    case "WebSearch":
    case "search_web":
      return { action: "Search the web", ...target("query") };
    case "AskUserQuestion":
    case "ask_question":
    case "request_user_input":
    case "request_user_input_async":
    case "cursor/ask_question": {
      const questions = questionsOf(input);
      if (questions.length) return { action: questions.length > 1 ? "Ask you some questions" : "Ask you a question", questions };
      break;
    }
    case "notify_user":
    case "plan_input": {
      const prompt = field(input, "Message") ?? field(input, "content");
      if (prompt) return { action: "Ask you a question", questions: [{ question: clip(prompt, 500), options: [] }] };
      break;
    }
  }
  const fields = fieldsOf(input);
  return { action: `Use ${clip(toolLabel(ask.toolName), 120)}`, ...(fields.length ? { fields } : {}) };
}

/**
 * What the lock screen says about a native permission, from its display: a
 * command, a file edit, a choice, or a tool with what it is for. Never parsed
 * back from the text.
 */
export function nativePermissionView(ask: Pick<NativePermissionAsk, "toolName" | "toolInput">, why?: string): AgentNotificationView {
  const display = nativePermissionDisplay(ask);
  if (display.command !== undefined) {
    return { view: "turn.approve.command", command: display.command, ...(why || display.note ? { why: why ?? display.note } : {}) };
  }
  if ((display.action === "Edit a file" || display.action === "Write a file" || display.action === "Edit a notebook") && display.target) {
    return { view: "turn.approve.edit", files: [{ path: display.target, added: 0, removed: 0 }], ...(why ? { summary: why } : {}) };
  }
  const first = display.questions?.[0];
  if (first) {
    const options = first.options.map((option) => option.label);
    return options.length
      ? { view: "turn.question.choice", question: first.question, options, ...(first.header ? { context: first.header } : {}) }
      : { view: "turn.question.open", question: first.question, ...(first.header ? { context: first.header } : {}) };
  }
  const field = display.fields?.[0];
  const summary = display.target ?? display.note ?? (field ? `${field.key}: ${field.value}` : undefined);
  return { view: "turn.approve.tool", tool: toolLabel(ask.toolName), ...(why ? { why } : {}), ...(summary ? { summary } : {}) };
}

/** What the board shows as text: what the session wants to do, as Claude Code's dialog says it. */
export function describeNativePermission(ask: Pick<NativePermissionAsk, "toolName" | "toolInput">): string {
  const display = nativePermissionDisplay(ask);
  const lines: string[] = [];
  if (display.command !== undefined) {
    lines.push(`${display.action}:`, display.command);
    if (display.note) lines.push("", display.note);
  } else if (display.target) {
    // "Edit /tmp/a.ts", "Fetch https://…", "Search the web for …", as the dialog says it.
    const verb = { "Edit a file": "Edit", "Write a file": "Write", "Edit a notebook": "Edit", "Fetch a page": "Fetch", "Search the web": "Search the web for" }[display.action];
    lines.push(verb ? `${verb} ${display.target}` : `${display.action}: ${display.target}`);
  } else {
    lines.push(display.questions?.length ? `${display.action}:` : display.action);
    for (const question of display.questions ?? []) {
      lines.push("", question.question);
      for (const option of question.options) lines.push(`- ${option.label}${option.description ? `: ${option.description}` : ""}`);
    }
    for (const { key, value } of display.fields ?? []) lines.push(`${key}: ${value}`);
  }
  return clip(lines.join("\n"), MAX_TEXT);
}

/** Validate the hook path physically too: symlinks must not escape projects. */
export async function nativePermissionContext(ask: NativePermissionAsk, record: Pick<ClaudeSessionRecord, "cwd">, projectsRoot = join(homedir(), ".claude", "projects")) {
  let hookPath: string | null = null;
  if (typeof ask.transcriptPath === "string" && basename(ask.transcriptPath) === `${ask.sessionId}.jsonl`) {
    try {
      const root = await realpath(projectsRoot);
      const candidate = await realpath(ask.transcriptPath);
      const rel = relative(root, candidate);
      if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
        && basename(candidate) === `${ask.sessionId}.jsonl`) hookPath = candidate;
    } catch { /* Missing/invalid hook path: use registry cwd, never ask.cwd. */ }
  }
  const paths = [hookPath, record.cwd ? claudeTranscriptPathForSession(record.cwd, ask.sessionId) : null];
  for (const path of paths) {
    if (!path) continue;
    const context = await readClaudePendingToolContext(path, ask.toolName);
    if (context) return context;
  }
  const { findClaudeTranscript } = await import("./tail/claude-source.js");
  const discovered = findClaudeTranscript(ask.sessionId);
  return discovered ? readClaudePendingToolContext(discovered.transcriptPath, ask.toolName) : null;
}

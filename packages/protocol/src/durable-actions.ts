import type { MetadataMap, ScoutId } from "./common.js";

// First implementation slice. Add work_item/question/approval only after ask,
// message_delivery, and checkback semantics prove out against real paths.
// `manual_review` is a recorded occurrence (see manual-review-occurrences.ts).
// It carries no due time and no lease, so nothing claims or runs it. Its one
// ask starts through the manual review dispatch entry point, not a worker.
// `manual_review_routine` is a saved Board review routine (see
// manual-review-board.ts). It is configuration held as a record: no due time,
// no lease, and nothing runs it.
export type DurableActionKind = "ask" | "message_delivery" | "checkback" | "manual_review" | "manual_review_routine";

export type DurableCheckbackMode =
  | "notify"
  | "scoutbot"
  | "agent"
  | "routine"
  | "tracker";

export interface DurableCheckbackMetadata extends MetadataMap {
  dueAt: number;
  mode?: DurableCheckbackMode;
  title?: string;
  body?: string;
  prompt?: string;
  ownerId?: ScoutId;
  conversationId?: ScoutId;
  recordId?: ScoutId;
  route?: unknown;
  recurrence?: unknown;
  /**
   * `routine` mode: the JavaScript module the runtime runs in its sandbox each
   * time the checkback comes due. Its default export gets the routine's facts
   * as data and `scout.post` as its one way to act.
   */
  code?: string;
  /** Where a routine's posts are filed: the project they belong to. */
  currentDirectory?: string;
  /** `routine` mode: optional cap on unsolicited posts, enforced before `scout.post`. */
  attentionBudget?: ScoutRoutineAttentionBudget;
  /** `routine` mode: past posts of a budgeted routine. Present whenever `attentionBudget` is. */
  offerLedger?: ScoutRoutineOfferLedger;
  /** `routine` mode: the state fingerprint of the last run that was offered or had nothing to say. */
  lastFingerprint?: string;
}

/** A routine fires again `everyMs` after each due time. No recurrence fires once. */
export interface DurableCheckbackRecurrence {
  everyMs: number;
}

/**
 * Why the runtime held back a routine's post, or why a run was quiet.
 * - `unchanged_fingerprint`: the module reported the same state fingerprint
 *   as the last offered run, so there is nothing new to say.
 * - `attention_budget`: the rolling window already holds `maxPostsPerWindow`
 *   unsolicited posts.
 * - `cooldown`: the last unsolicited post is younger than `cooldownMs`.
 * - `unknown_history`: the routine has an attention budget but its offer
 *   ledger is missing or unreadable, so it cannot prove it has not already
 *   offered. It stays quiet for one full window and then starts a new ledger.
 * - `invalid_budget`: the stored attention budget does not validate.
 */
export type ScoutRoutineSuppressionReason =
  | "unchanged_fingerprint"
  | "attention_budget"
  | "cooldown"
  | "unknown_history"
  | "invalid_budget";

/** The last time a routine fired, kept on the action for readers. */
export interface ScoutRoutineRun {
  at: number;
  ok: boolean;
  posts: ScoutId[];
  error?: string;
  logs?: string[];
  /** True when the run ended with no post: nothing new, or every post held back. */
  quiet?: boolean;
  /** Posts the module asked for that the runtime held back. */
  suppressedPosts?: number;
  /** Why the first held-back post was held back. */
  suppressionReason?: ScoutRoutineSuppressionReason;
  /** The state fingerprint the module reported this run, through `scout.fingerprint`. */
  fingerprint?: string;
}

/**
 * Optional per-routine cap on unsolicited posts. A wake is not a reason to
 * speak: the runtime checks this before each `scout.post` and holds the post
 * back when the cap is reached. Give `maxPostsPerWindow` with `windowMs`, a
 * `cooldownMs`, or both.
 */
export interface ScoutRoutineAttentionBudget {
  /** Unsolicited posts allowed in any rolling `windowMs`. */
  maxPostsPerWindow?: number;
  windowMs?: number;
  /** Least time between two unsolicited posts. */
  cooldownMs?: number;
}

/**
 * The record of a budgeted routine's past posts, kept on the action. Without a
 * readable ledger the routine cannot prove what it last offered, so it stays
 * quiet (`unknown_history`).
 */
export interface ScoutRoutineOfferLedger {
  /** Times of unsolicited posts still inside the budget's horizon, oldest first. */
  posts: number[];
  /** Set after unknown history: no post before this time. */
  heldUntil?: number;
}

export const SCOUT_ROUTINE_LIMITS = {
  /** The shortest recurrence. Routines are for minutes and hours, not polling. */
  minEveryMs: 60_000,
  /** Live routines one runtime holds. */
  maxRoutines: 50,
  /** Posts one firing may make. */
  postsPerRun: 3,
  codeCharacters: 16_000,
  /** Shortest attention window or cooldown. */
  minAttentionWindowMs: 60_000,
  /** Longest attention window or cooldown: 30 days. */
  maxAttentionWindowMs: 30 * 24 * 60 * 60_000,
  /** Most posts an attention window may allow. */
  maxPostsPerWindow: 100,
  /** Longest state fingerprint a routine may report. */
  fingerprintCharacters: 256,
} as const;

function isAttentionSpan(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= SCOUT_ROUTINE_LIMITS.minAttentionWindowMs
    && value <= SCOUT_ROUTINE_LIMITS.maxAttentionWindowMs;
}

/** Check an attention budget. Returns the budget with only known fields, or an error code. */
export function validateScoutRoutineAttentionBudget(
  value: unknown,
): { ok: true; budget: ScoutRoutineAttentionBudget } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "attention_budget_invalid" };
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== "maxPostsPerWindow" && key !== "windowMs" && key !== "cooldownMs") return { ok: false, error: "attention_budget_invalid" };
  }
  const { maxPostsPerWindow, windowMs, cooldownMs } = input;
  const hasWindow = maxPostsPerWindow !== undefined || windowMs !== undefined;
  if (hasWindow) {
    if (typeof maxPostsPerWindow !== "number" || !Number.isSafeInteger(maxPostsPerWindow)
      || maxPostsPerWindow < 1 || maxPostsPerWindow > SCOUT_ROUTINE_LIMITS.maxPostsPerWindow) {
      return { ok: false, error: "attention_budget_posts_invalid" };
    }
    if (!isAttentionSpan(windowMs)) return { ok: false, error: "attention_budget_window_invalid" };
  }
  if (cooldownMs !== undefined && !isAttentionSpan(cooldownMs)) return { ok: false, error: "attention_budget_cooldown_invalid" };
  if (!hasWindow && cooldownMs === undefined) return { ok: false, error: "attention_budget_empty" };
  return {
    ok: true,
    budget: {
      ...(hasWindow ? { maxPostsPerWindow: maxPostsPerWindow as number, windowMs: windowMs as number } : {}),
      ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    },
  };
}

/** How far back a budget looks: the longer of its window and its cooldown. */
export function scoutRoutineAttentionHorizonMs(budget: ScoutRoutineAttentionBudget): number {
  return Math.max(budget.windowMs ?? 0, budget.cooldownMs ?? 0);
}

/** Read a stored offer ledger. `null` means the history is unknown. */
export function readScoutRoutineOfferLedger(value: unknown): ScoutRoutineOfferLedger | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { posts, heldUntil } = value as Record<string, unknown>;
  if (!Array.isArray(posts) || !posts.every(at => typeof at === "number" && Number.isFinite(at))) return null;
  if (heldUntil !== undefined && (typeof heldUntil !== "number" || !Number.isFinite(heldUntil))) return null;
  return {
    posts: [...posts as number[]].sort((a, b) => a - b),
    ...(heldUntil !== undefined ? { heldUntil: heldUntil as number } : {}),
  };
}

/**
 * Decide whether a budgeted routine may post now. Returns `null` when it may,
 * or the reason it must stay quiet.
 */
export function scoutRoutineAttentionDecision(
  budget: ScoutRoutineAttentionBudget,
  ledger: ScoutRoutineOfferLedger,
  now: number,
): Extract<ScoutRoutineSuppressionReason, "attention_budget" | "cooldown" | "unknown_history"> | null {
  if (ledger.heldUntil !== undefined && now < ledger.heldUntil) return "unknown_history";
  const last = ledger.posts[ledger.posts.length - 1];
  if (budget.cooldownMs !== undefined && last !== undefined && now - last < budget.cooldownMs) return "cooldown";
  if (budget.maxPostsPerWindow !== undefined && budget.windowMs !== undefined) {
    const windowStart = now - budget.windowMs;
    const inWindow = ledger.posts.filter(at => at > windowStart).length;
    if (inWindow >= budget.maxPostsPerWindow) return "attention_budget";
  }
  return null;
}

export type ScoutTrackerProbe =
  | {
      kind: "gh-run";
      repo: string;
      runId?: number;
      workflow?: string;
      branch?: string;
      tag?: string;
    }
  | {
      kind: "gh-pr";
      repo: string;
      pr: number;
    }
  | {
      kind: "npm";
      package: string;
      version: string;
    }
  | {
      kind: "http";
      url: string;
      expectStatus?: number;
      expectBodyContains?: string;
      failStatus?: number;
    };

export type ScoutTrackerOutcomeState =
  | "pending"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface ScoutTrackerProbeResult {
  state: Exclude<ScoutTrackerOutcomeState, "timed_out">;
  summary: string;
  url?: string;
  detail?: string;
  digest?: string;
  /** True when the remote object has not appeared yet (honored during the first-run grace window). */
  notFound?: boolean;
}

export type ScoutTrackerWakeOn = "on_failure" | "on_success" | "always" | "defer_success";

export interface ScoutTrackerCallback {
  /** Publish a durable Feed post when the tracker settles. Defaults to true. */
  post?: boolean;
  /** Publish a Scout Desk callout (and looseEnd on failure/timeout). Defaults to true. */
  notifyDesk?: boolean;
  /** Optional Scout agent ID to wake with a pointer to the tracker outcome and post. */
  wakeAgent?: ScoutId;
  /** When to wake `wakeAgent`: defaults to "on_failure" if wakeAgent is set. */
  wakeOn?: ScoutTrackerWakeOn;
}

export interface ScoutTrackerCheck {
  at: number;
  state: ScoutTrackerOutcomeState;
  summary: string;
  url?: string;
  detail?: string;
  error?: string;
}

export interface DurableTrackerMetadata extends DurableCheckbackMetadata {
  mode: "tracker";
  probe: ScoutTrackerProbe;
  callback?: ScoutTrackerCallback;
  intervalMs: number;
  timeoutAt: number;
  graceUntil: number;
  checks: number;
  lastCheck?: ScoutTrackerCheck;
  firedStateKey?: string;
  postId?: ScoutId;
  wakeInvocationId?: ScoutId;
  /** Invocation that carried this success as a pointer on a later tracker wake. */
  receiptInvocationId?: ScoutId;
  wakeError?: string;
}

export const SCOUT_TRACKER_LIMITS = {
  minIntervalMs: 5_000,
  defaultIntervalMs: 15_000,
  defaultTimeoutMs: 30 * 60_000,
  maxTimeoutMs: 24 * 60 * 60_000,
  defaultGraceMs: 15_000,
  maxTrackers: 50,
  maxTitleChars: 120,
} as const;

export type DurableActionState =
  | "pending"
  | "leased"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export type DurableAttemptState =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface DurableAction {
  id: ScoutId;
  kind: DurableActionKind;
  subjectId: ScoutId;
  authorityCellId: ScoutId;
  state: DurableActionState;
  idempotencyKey?: string;
  leaseOwner?: string;
  leaseGeneration: number;
  leaseExpiresAt?: number;
  createdAt: number;
  updatedAt: number;
  metadata?: MetadataMap;
}

export interface DurableAttempt {
  id: ScoutId;
  actionId: ScoutId;
  attempt: number;
  state: DurableAttemptState;
  leaseGeneration: number;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  metadata?: MetadataMap;
}

export interface DurableCheckpoint {
  actionId: ScoutId;
  name: string;
  payload?: unknown;
  ownerAttemptId?: ScoutId;
  leaseOwner?: string;
  leaseGeneration?: number;
  createdAt: number;
}

export interface DurableSignal {
  actionId: ScoutId;
  name: string;
  payload?: unknown;
  leaseOwner?: string;
  leaseGeneration?: number;
  emittedAt: number;
}

export interface DurableActionCreateInput {
  id: ScoutId;
  kind: DurableActionKind;
  subjectId: ScoutId;
  authorityCellId: ScoutId;
  idempotencyKey?: string;
  createdAt: number;
  metadata?: MetadataMap;
}

export interface DurableActionClaimInput {
  actionId: ScoutId;
  owner: string;
  leaseMs: number;
  claimedAt: number;
}

export interface DurableActionHeartbeatInput {
  actionId: ScoutId;
  owner: string;
  generation: number;
  leaseMs: number;
  heartbeatAt: number;
}

export interface DurableActionLease {
  owner: string;
  generation: number;
  expiresAt: number;
}

export interface DurableActionCommandReceipt {
  accepted: boolean;
  duplicate?: boolean;
  action: DurableAction;
  lease?: DurableActionLease;
  events: string[];
}

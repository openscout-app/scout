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
}

/** A routine fires again `everyMs` after each due time. No recurrence fires once. */
export interface DurableCheckbackRecurrence {
  everyMs: number;
}

/** The last time a routine fired, kept on the action for readers. */
export interface ScoutRoutineRun {
  at: number;
  ok: boolean;
  posts: ScoutId[];
  error?: string;
  logs?: string[];
}

export const SCOUT_ROUTINE_LIMITS = {
  /** The shortest recurrence. Routines are for minutes and hours, not polling. */
  minEveryMs: 60_000,
  /** Live routines one runtime holds. */
  maxRoutines: 50,
  /** Posts one firing may make. */
  postsPerRun: 3,
  codeCharacters: 16_000,
} as const;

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

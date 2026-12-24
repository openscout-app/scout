import { appendDailyOfferLedger, initialWakeMetadata, linkedRun, planCheckbackWake, recordContractOperatorPosts, type CheckbackWorkReader } from "./checkback-wake.js";
import { randomUUID } from "node:crypto";
import {
  readScoutRoutineOfferLedger,
  SCOUT_ROUTINE_LIMITS,
  scoutRoutineAttentionDecision,
  scoutRoutineAttentionHorizonMs,
  validateScoutRoutineAttentionBudget,
  type DurableAction,
  type DurableAttempt,
  type DurableCheckbackMetadata,
  type ScoutPostLink,
  type ScoutRoutineAttentionBudget,
  type ScoutRoutineOfferLedger,
  type ScoutRoutineRun,
  type ScoutRoutineSuppressionReason,
  type WorkItemRecord,
} from "@openscout/protocol";
import type { BrokerJournalEntry } from "./broker-mutations.js";
import { runSandboxedFunction, type SandboxFunction, type SandboxRun } from "./task-callback-sandbox.js";

/**
 * Routines: checkback durable actions in `routine` mode. Each one holds a
 * JavaScript module and a due time. When it comes due the runtime runs the
 * module in the callback sandbox, with `scout.post` as its one way to act, and
 * then moves the due time on by the recurrence or ends the routine.
 *
 * One timer, armed for the earliest due time; nothing polls. A firing first
 * records a lease, so a runtime that stops mid-run fires that routine again
 * once the lease runs out (at least once, never in parallel). A runtime that
 * was down across several due times fires once and skips to the next slot.
 *
 * Quiet by default. A run that posts nothing is recorded as quiet. A module
 * may report a state fingerprint with `scout.fingerprint(value)`; when it
 * matches the last offered run's, every later `scout.post` in that run is held
 * back. A routine with an `attentionBudget` has each post checked against its
 * offer ledger first, and stays quiet when that ledger is missing or unreadable.
 * A held-back post resolves `{ suppressed: true, reason }`; it does not throw.
 */
const LEASE_MS = 60_000;
/** setTimeout's ceiling; a later due time re-arms when this one fires. */
const MAX_TIMER_MS = 2_147_483_647;

export class RoutineError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type RoutinePostInput = { routine: DurableAction; text: string; links?: ScoutPostLink[] };

export interface RoutineDeskHooks {
  callout(input: { routine: DurableAction; payload: Record<string, unknown> }): Promise<unknown>;
  looseEnd(input: { routine: DurableAction; payload: Record<string, unknown> }): Promise<unknown>;
}

export interface RoutineRunnerDeps {
  nodeId: string;
  getWorkItem?: CheckbackWorkReader;
  applyWorkItem?: (record: WorkItemRecord) => Promise<void>;
  listActions(): Iterable<DurableAction>;
  getAction(actionId: string): DurableAction | null;
  runDurableWrite: <T>(work: () => Promise<T>) => Promise<T>;
  commitEntries: (
    entries: BrokerJournalEntry | BrokerJournalEntry[],
    applyRuntime: (entries: BrokerJournalEntry[]) => Promise<void>,
  ) => Promise<unknown>;
  post(input: RoutinePostInput): Promise<{ id: string }>;
  /** Optional Desk conduit hooks (`scout.desk.callout` / `scout.desk.looseEnd`). */
  desk?: RoutineDeskHooks;
  /** Read-only facts about the runtime, passed to the module as `data.runtime`. */
  facts?(): Record<string, unknown>;
  runCode?: (input: { code: string; data: Record<string, unknown>; scout: Record<string, SandboxFunction> }) => Promise<SandboxRun>;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (line: string) => void;
}

export type RoutineCreateInput = {
  title: string;
  code: string;
  /** First due time; defaults to now. */
  dueAt?: number;
  everyMs?: number;
  ownerId?: string;
  recordId?: string;
  currentDirectory?: string;
  attentionBudget?: ScoutRoutineAttentionBudget;
};

/** A budgeted routine's attention state for one run, read at the start of the run. */
type AttentionState =
  | { kind: "none" }
  | { kind: "held"; reason: ScoutRoutineSuppressionReason; ledger?: ScoutRoutineOfferLedger }
  | { kind: "budget"; budget: ScoutRoutineAttentionBudget; ledger: ScoutRoutineOfferLedger };

function readAttentionState(metadata: DurableCheckbackMetadata, firedAt: number): AttentionState {
  if (metadata.attentionBudget === undefined) return { kind: "none" };
  const checked = validateScoutRoutineAttentionBudget(metadata.attentionBudget);
  if (!checked.ok) return { kind: "held", reason: "invalid_budget" };
  const ledger = readScoutRoutineOfferLedger(metadata.offerLedger);
  const recoveryEnd = firedAt + scoutRoutineAttentionHorizonMs(checked.budget);
  // A clock rollback or a corrupt future timestamp must not silence a routine indefinitely.
  if (!ledger || ledger.posts.some(at => at > firedAt) || (ledger.heldUntil ?? 0) > recoveryEnd) {
    // Cannot prove what was last offered: stay quiet for one full horizon, then start over.
    return { kind: "held", reason: "unknown_history", ledger: { posts: [], heldUntil: recoveryEnd } };
  }
  return { kind: "budget", budget: checked.budget, ledger };
}

/** Drop ledger entries no rule can still see. */
function pruneLedger(budget: ScoutRoutineAttentionBudget, ledger: ScoutRoutineOfferLedger, now: number): ScoutRoutineOfferLedger {
  const horizon = scoutRoutineAttentionHorizonMs(budget);
  const keep = Math.max(SCOUT_ROUTINE_LIMITS.maxPostsPerWindow, 1);
  const posts = ledger.posts.filter(at => now - at < horizon).slice(-keep);
  return { posts, ...(ledger.heldUntil !== undefined && ledger.heldUntil > now ? { heldUntil: ledger.heldUntil } : {}) };
}

function metadataOf(action: DurableAction): DurableCheckbackMetadata {
  return (action.metadata ?? {}) as DurableCheckbackMetadata;
}

export function isRoutine(action: DurableAction | null | undefined): action is DurableAction {
  return Boolean(action && action.kind === "checkback" && metadataOf(action).mode === "routine");
}

export function routineEveryMs(action: DurableAction): number | undefined {
  const recurrence = metadataOf(action).recurrence as { everyMs?: unknown } | undefined;
  const everyMs = recurrence && typeof recurrence === "object" ? recurrence.everyMs : undefined;
  return typeof everyMs === "number" && Number.isFinite(everyMs) && everyMs >= SCOUT_ROUTINE_LIMITS.minEveryMs ? everyMs : undefined;
}

const LIVE = new Set<DurableAction["state"]>(["pending", "waiting", "leased", "running"]);

/** When this routine next needs the runner: its due time, or its lease end while it runs. */
function wakeAt(action: DurableAction): number | undefined {
  if (!LIVE.has(action.state)) return undefined;
  if (action.state === "leased" || action.state === "running") return action.leaseExpiresAt ?? 0;
  const dueAt = metadataOf(action).dueAt;
  return typeof dueAt === "number" && Number.isFinite(dueAt) ? dueAt : undefined;
}

/** The first slot on the `dueAt + k * everyMs` grid that is after `now`. */
export function nextDueAt(dueAt: number, everyMs: number, now: number): number {
  if (dueAt > now) return dueAt;
  return dueAt + (Math.floor((now - dueAt) / everyMs) + 1) * everyMs;
}

export class RoutineRunner {
  private timer: unknown;
  private stopped = true;
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly owner: string;

  constructor(private readonly deps: RoutineRunnerDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((run, ms) => {
      const handle = setTimeout(run, ms);
      (handle as { unref?: () => void }).unref?.();
      return handle;
    });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.owner = `routines@${deps.nodeId}`;
  }

  start(): void {
    this.stopped = false;
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  list(): DurableAction[] {
    return [...this.deps.listActions()].filter(isRoutine).sort((a, b) => a.createdAt - b.createdAt);
  }

  async create(input: RoutineCreateInput): Promise<DurableAction> {
    const title = input.title?.trim();
    if (!title || title.length > 120) throw new RoutineError("routine_title_required");
    const code = input.code;
    if (typeof code !== "string" || !code.trim() || code.length > SCOUT_ROUTINE_LIMITS.codeCharacters) throw new RoutineError("routine_code_invalid");
    if (input.everyMs !== undefined && (!Number.isSafeInteger(input.everyMs) || input.everyMs < SCOUT_ROUTINE_LIMITS.minEveryMs)) {
      throw new RoutineError("routine_every_too_short");
    }
    const now = this.now();
    const dueAt = input.dueAt ?? now;
    if (!Number.isSafeInteger(dueAt)) throw new RoutineError("routine_due_invalid");
    let attentionBudget: ScoutRoutineAttentionBudget | undefined;
    if (input.attentionBudget !== undefined) {
      const checked = validateScoutRoutineAttentionBudget(input.attentionBudget);
      if (!checked.ok) throw new RoutineError(checked.error);
      attentionBudget = checked.budget;
    }
    const id = `routine-${randomUUID()}`;
    const action = await this.deps.runDurableWrite(async () => {
      const live = this.list().filter(routine => LIVE.has(routine.state)).length;
      if (live >= SCOUT_ROUTINE_LIMITS.maxRoutines) throw new RoutineError("routine_limit_reached", 409);
      const work = linkedRun(input.recordId, this.deps.getWorkItem);
      const metadata: DurableCheckbackMetadata = {
        dueAt, mode: "routine", title, code, runs: 0,
        ...(input.everyMs ? { recurrence: { everyMs: input.everyMs } } : {}),
        ...(input.ownerId ? { ownerId: input.ownerId } : {}),
        ...(input.recordId ? { recordId: input.recordId } : {}),
        ...(work ? initialWakeMetadata(work, now) : {}),
        ...(input.currentDirectory ? { currentDirectory: input.currentDirectory } : {}),
        ...(attentionBudget ? { attentionBudget, offerLedger: { posts: [] } } : {}),
      };
      const created: DurableAction = {
        id, kind: "checkback", subjectId: id, authorityCellId: this.deps.nodeId, state: "pending",
        leaseGeneration: 0, createdAt: now, updatedAt: now, metadata,
      };
      await this.deps.commitEntries({ kind: "durable.action.record", action: created }, async () => {});
      return created;
    });
    this.arm();
    return action;
  }

  async cancel(actionId: string): Promise<DurableAction> {
    const action = await this.deps.runDurableWrite(async () => {
      const current = this.deps.getAction(actionId);
      if (!isRoutine(current)) throw new RoutineError("routine_not_found", 404);
      if (!LIVE.has(current.state)) return current;
      const next: DurableAction = { ...current, state: "cancelled", leaseOwner: undefined, leaseExpiresAt: undefined, updatedAt: this.now() };
      await this.deps.commitEntries({ kind: "durable.action.record", action: next }, async () => {});
      return next;
    });
    this.arm();
    return action;
  }

  /** Arm the one timer for the earliest wake time. Cheap; call after any routine write. */
  arm(): void {
    if (this.stopped) return;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    let earliest: number | undefined;
    for (const routine of this.list()) {
      if (this.inFlight.has(routine.id)) continue;
      const at = wakeAt(routine);
      if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
    }
    if (earliest === undefined) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, earliest - this.now()));
    this.timer = this.setTimer(() => { this.timer = undefined; void this.fireDue(); }, delay);
  }

  /** Fire every routine that is due now. Resolves when they have all finished. */
  async fireDue(): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    const due = this.list().filter(routine => !this.inFlight.has(routine.id) && (wakeAt(routine) ?? Infinity) <= now);
    const runs = due.map(routine => this.fire(routine.id));
    this.arm();
    await Promise.all(runs);
  }

  private async reportNotRun(routine: DurableAction, error: string, posts: string[], postedAts: number[]): Promise<SandboxRun> {
    try {
      const { id } = await this.deps.post({ routine, text: `${metadataOf(routine).title ?? "Routine"} ${error}.` });
      posts.push(id);
      postedAts.push(this.now());
    } catch (cause) {
      error += `; the report failed: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
    return { ok: false, error, logs: [] };
  }

  private async fire(actionId: string): Promise<void> {
    this.inFlight.add(actionId);
    try {
      const firedAt = this.now();
      const leaseResult = await this.deps.runDurableWrite(async () => {
        const current = this.deps.getAction(actionId);
        if (!isRoutine(current) || (wakeAt(current) ?? Infinity) > firedAt) return null;
        const meta = metadataOf(current);
        const work = linkedRun(meta.recordId, this.deps.getWorkItem);
        const recurs = routineEveryMs(current) !== undefined;
        // Someone asked for a single run by its time, and an interrupted run is still owed. Neither waits for news.
        const owed = !recurs || current.state === "running" || current.state === "leased";
        const gate = work && planCheckbackWake(work, meta, firedAt, { trigger: owed ? "manual" : "timer" });
        const reason = gate?.decision.reason;
        const outOfBudget = gate?.decision.action === "stop" && reason !== "accepted" && reason !== "cancelled";
        // A routine that ends here without its run says so, unless the requester ended a recurring one.
        const notRun = work && gate && gate.decision.action !== "wake" && (!recurs || outOfBudget)
          ? `did not run: "${work.title}" is ${outOfBudget ? "stopped, " : ""}${gate.decision.reason.replaceAll("_", " ")}`
          : undefined;
        if (gate && gate.decision.action !== "wake" && !notRun) {
          const everyMs = gate.decision.action === "stay_silent" && routineEveryMs(current);
          const quiet: DurableAction = {
            ...current, state: everyMs ? "pending" : "completed", updatedAt: firedAt,
            leaseOwner: undefined, leaseExpiresAt: undefined,
            metadata: {
              ...meta, ...gate.nextMetadata,
              dueAt: everyMs ? nextDueAt(meta.dueAt, everyMs, firedAt) : meta.dueAt,
            },
          };
          await this.deps.commitEntries({ kind: "durable.action.record", action: quiet }, async () => {});
          return null;
        }
        const next: DurableAction = {
          ...current, state: "running", leaseOwner: this.owner,
          ...(gate ? { metadata: { ...meta, ...gate.nextMetadata } } : {}),
          leaseGeneration: current.leaseGeneration + 1, leaseExpiresAt: firedAt + LEASE_MS, updatedAt: firedAt,
        };
        await this.deps.commitEntries({ kind: "durable.action.record", action: next }, async () => {});
        return {
          leased: next, notRun,
          contractBudget: gate && work ? {
            workId: work.id,
            allowOperatorPost: gate.decision.allowOperatorPost,
            dailyOperatorPostsUsed: gate.dailyOperatorPostsUsed,
            operatorPostsPerDayCap: gate.operatorPostsPerDayCap,
          } : undefined,
        };
      });
      if (!leaseResult) return;
      const { leased, notRun, contractBudget } = leaseResult;
      const metadata = metadataOf(leased);
      const run = Number(metadata.runs ?? 0) + (notRun ? 0 : 1);
      const posts: string[] = [];
      const postTimestamps: number[] = [];
      let pendingContractPosts = 0;
      const lastFingerprint = typeof metadata.lastFingerprint === "string" ? metadata.lastFingerprint : undefined;
      let fingerprint: string | undefined;
      const offeredFingerprints = new Set<string>();
      let pendingPosts = 0;
      let suppressedPosts = 0;
      let suppressionReason: ScoutRoutineSuppressionReason | undefined;
      // Held back for want of attention, not for want of news: the state is still unoffered.
      let heldForAttention = false;
      const attention = readAttentionState(metadata, firedAt);
      let ledger: ScoutRoutineOfferLedger | undefined = attention.kind === "budget"
        ? attention.ledger
        : attention.kind === "held"
          ? attention.ledger
          : contractBudget
            ? (readScoutRoutineOfferLedger(metadata.offerLedger) ?? undefined)
            : undefined;
      const hold = (reason: ScoutRoutineSuppressionReason) => {
        suppressedPosts += 1;
        suppressionReason ??= reason;
        if (reason !== "unchanged_fingerprint") heldForAttention = true;
        return { suppressed: true, reason };
      };
      const post: SandboxFunction = async (arg) => {
        const input = (typeof arg === "string" ? { text: arg } : arg) as { text?: unknown; links?: unknown } | null;
        if (!input || typeof input.text !== "string") throw new Error("scout.post takes a string or { text, links }");
        if (posts.length + pendingPosts + suppressedPosts >= SCOUT_ROUTINE_LIMITS.postsPerRun) throw new Error(`a routine posts at most ${SCOUT_ROUTINE_LIMITS.postsPerRun} times per run`);
        if (fingerprint !== undefined && fingerprint === lastFingerprint) return hold("unchanged_fingerprint");
        if (attention.kind === "held") return hold(attention.reason);
        if (attention.kind === "budget") {
          // Parallel calls reserve capacity until the post succeeds or fails.
          const now = this.now();
          const offers = pendingPosts ? { ...ledger!, posts: [...ledger!.posts, ...Array<number>(pendingPosts).fill(now)] } : ledger!;
          const reason = scoutRoutineAttentionDecision(attention.budget, offers, now);
          if (reason) return hold(reason);
        }
        if (contractBudget) {
          if (!contractBudget.allowOperatorPost || contractBudget.dailyOperatorPostsUsed + pendingContractPosts >= contractBudget.operatorPostsPerDayCap) {
            return hold("attention_budget");
          }
          pendingContractPosts += 1;
        }
        const links = Array.isArray(input.links) ? input.links as ScoutPostLink[] : undefined;
        const postingFingerprint = fingerprint;
        pendingPosts += 1;
        let created: { id: string };
        try {
          created = await this.deps.post({ routine: leased, text: input.text, links });
        } catch (error) {
          if (contractBudget) pendingContractPosts = Math.max(0, pendingContractPosts - 1);
          throw error;
        } finally {
          pendingPosts -= 1;
        }
        if (postingFingerprint !== undefined) offeredFingerprints.add(postingFingerprint);
        const postedAt = this.now();
        posts.push(created.id);
        postTimestamps.push(postedAt);
        if (attention.kind === "budget") ledger = { ...ledger!, posts: [...ledger!.posts, postedAt] };
        else if (contractBudget) ledger = appendDailyOfferLedger(ledger, [postedAt], postedAt);
        return { id: created.id };
      };
      const fingerprintFn: SandboxFunction = async (arg) => {
        if (typeof arg !== "string" || !arg || arg.length > SCOUT_ROUTINE_LIMITS.fingerprintCharacters) {
          throw new Error(`scout.fingerprint takes a string of 1 to ${SCOUT_ROUTINE_LIMITS.fingerprintCharacters} characters`);
        }
        fingerprint = arg;
        return { unchanged: arg === lastFingerprint };
      };
      const scoutFunctions: Record<string, SandboxFunction> = { post, fingerprint: fingerprintFn };
      if (this.deps.desk) {
        const deskHooks = this.deps.desk;
        scoutFunctions["desk.callout"] = async (arg) => {
          const payload = (typeof arg === "string" ? { text: arg } : arg) as Record<string, unknown> | null;
          if (!payload || typeof payload !== "object") throw new Error("scout.desk.callout takes a string or { text, tone?, ttlMs?, speak?, action?, clear? }");
          return deskHooks.callout({ routine: leased, payload });
        };
        scoutFunctions["desk.looseEnd"] = async (arg) => {
          const payload = arg as Record<string, unknown> | null;
          if (!payload || typeof payload !== "object") throw new Error("scout.desk.looseEnd takes { key, title?, subtitle?, project?, url?, cleared? }");
          return deskHooks.looseEnd({ routine: leased, payload });
        };
      }
      const lastFired = metadata.lastRun as ScoutRoutineRun | undefined;
      const runCode = this.deps.runCode ?? runSandboxedFunction;
      const result = notRun ? await this.reportNotRun(leased, notRun, posts, postTimestamps) : await runCode({
        code: String(metadata.code ?? ""),
        data: {
          routine: {
            id: leased.id, title: metadata.title ?? "", run, firedAt, dueAt: metadata.dueAt,
            ...(lastFired ? { lastFiredAt: lastFired.at } : {}),
            ...(lastFingerprint !== undefined ? { lastFingerprint } : {}),
            ...(attention.kind !== "none" ? { attentionBudget: metadata.attentionBudget } : {}),
            ...(routineEveryMs(leased) ? { everyMs: routineEveryMs(leased) } : {}),
          },
          runtime: this.deps.facts?.() ?? {},
        },
        scout: scoutFunctions,
      }).catch((error: unknown): SandboxRun => ({ ok: false, error: error instanceof Error ? error.message : String(error), logs: [] }));
      const completedAt = this.now();
      const lastRun: ScoutRoutineRun = {
        at: firedAt, ok: result.ok, posts,
        ...(result.ok ? {} : { error: result.error }),
        ...(result.logs.length ? { logs: result.logs.slice(0, 5) } : {}),
        ...(posts.length === 0 ? { quiet: true } : {}),
        ...(suppressedPosts ? { suppressedPosts, suppressionReason } : {}),
        ...(fingerprint !== undefined ? { fingerprint } : {}),
      };
      // The fingerprint identifies the state, not a post. Only a wholly
      // withheld state is still owed when the next window opens.
      const nextFingerprint = fingerprint !== undefined && result.ok && (!heldForAttention || offeredFingerprints.has(fingerprint))
        ? fingerprint : lastFingerprint;
      const nextLedger = ledger && attention.kind === "budget"
        ? pruneLedger(attention.budget, ledger, completedAt)
        : ledger && contractBudget
          ? appendDailyOfferLedger(ledger, [], completedAt)
          : ledger;
      await this.deps.runDurableWrite(async () => {
        const current = this.deps.getAction(actionId);
        // Cancelled, or taken over after the lease ran out: this run's outcome is not the routine's.
        if (!current || current.leaseOwner !== this.owner || current.leaseGeneration !== leased.leaseGeneration) return;
        const everyMs = routineEveryMs(current);
        const currentMetadata = metadataOf(current);
        const next: DurableAction = {
          ...current,
          state: notRun ? (posts.length ? "completed" : "failed") : everyMs ? "pending" : result.ok ? "completed" : "failed",
          leaseOwner: undefined, leaseExpiresAt: undefined, updatedAt: completedAt,
          metadata: {
            ...currentMetadata, runs: run, lastRun,
            ...(nextFingerprint !== undefined ? { lastFingerprint: nextFingerprint } : {}),
            ...(nextLedger ? { offerLedger: nextLedger } : {}),
            dueAt: everyMs ? nextDueAt(currentMetadata.dueAt, everyMs, completedAt) : currentMetadata.dueAt,
          },
        };
        const attempt: DurableAttempt = {
          id: `${actionId}:run:${run}`, actionId, attempt: run, state: result.ok ? "completed" : "failed",
          leaseGeneration: leased.leaseGeneration, startedAt: firedAt, completedAt,
          ...(result.ok ? {} : { error: result.error }),
          metadata: {
            posts, ...(result.logs.length ? { logs: result.logs.slice(0, 5) } : {}),
            ...(posts.length === 0 ? { quiet: true } : {}),
            ...(suppressedPosts ? { suppressedPosts, suppressionReason } : {}),
          },
        };
        const entries: BrokerJournalEntry[] = [
          ...(notRun ? [] : [{ kind: "durable.attempt.record" as const, attempt }]),
          { kind: "durable.action.record", action: next },
        ];
        const work = contractBudget && postTimestamps.length > 0
          ? linkedRun(contractBudget.workId, this.deps.getWorkItem)
          : undefined;
        const nextWork = work ? recordContractOperatorPosts(work, postTimestamps, completedAt) : undefined;
        if (nextWork) entries.push({ kind: "collaboration.record", record: nextWork });
        await this.deps.commitEntries(entries, async () => {
          if (nextWork) await this.deps.applyWorkItem?.(nextWork);
        });
      });
      this.deps.log?.(`[openscout-runtime] routine ${actionId} (${metadata.title ?? ""}) run ${run} ${result.ok ? "ran" : `failed: ${result.error}`}; posts ${posts.join(", ") || "none"}${suppressedPosts ? `; held back ${suppressedPosts} (${suppressionReason})` : ""}`);
    } catch (error) {
      this.deps.log?.(`[openscout-runtime] routine ${actionId} did not run: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.inFlight.delete(actionId);
      this.arm();
    }
  }
}

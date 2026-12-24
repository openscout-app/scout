import { appendDailyOfferLedger, initialWakeMetadata, linkedRun, planCheckbackWake, recordContractOperatorPosts, resumeReservedDelivery, type CheckbackWorkReader } from "./checkback-wake.js";
import { createHash, randomUUID } from "node:crypto";
import {
  readScoutRoutineOfferLedger,
  SCOUT_TRACKER_LIMITS,
  type DurableAction,
  type WorkItemRecord,
  type DurableAttempt,
  type DurableTrackerMetadata,
  type ScoutPostLink,
  type ScoutTrackerCallback,
  type ScoutTrackerCheck,
  type ScoutTrackerOutcomeState,
  type ScoutTrackerProbe,
  type ScoutTrackerProbeResult,
} from "@openscout/protocol";
import type { BrokerJournalEntry } from "./broker-mutations.js";
import {
  defaultTrackerTitle,
  runTrackerProbe,
  validateTrackerProbe,
  type TrackerProbeDeps,
} from "./tracker-probes.js";

/**
 * Deterministic Trackers: checkback durable actions in `tracker` mode.
 *
 * A tracker watches an external long-running condition (GitHub Actions run,
 * PR checks, npm version, HTTP endpoint) with deterministic code — burning
 * zero LLM tokens while waiting — and fires terminal callbacks once when it
 * succeeds, fails, cancels, or times out:
 *
 *   - Persisted as a DurableAction (survives runtime restarts, lease-protected).
 *   - First-run grace window (15s default, inspired by paperclip task-watchdogs)
 *     prevents false-failing before an async remote run appears in APIs.
 *   - Level-triggered state-digest idempotency (`firedStateKey`, inspired by
 *     paperclip issue-dependency-wakeups) guarantees at-most-once terminal
 *     notifications and agent wakes across restarts.
 *   - Pointer-based wakeups (inspired by vercel/board software-factory): writes
 *     a durable Feed post first, then wakes the target agent with the tracker ID
 *     and post ID so remote output is read as data rather than prompt injection.
 */
const LEASE_MS = 45_000;
const MAX_TIMER_MS = 2_147_483_647;
const LIVE = new Set<DurableAction["state"]>(["pending", "waiting", "leased", "running"]);

export class TrackerError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface TrackerDeskHooks {
  callout(input: { tracker: DurableAction; payload: Record<string, unknown> }): Promise<unknown>;
  looseEnd(input: { tracker: DurableAction; payload: Record<string, unknown> }): Promise<unknown>;
}

export interface TrackerWakeInput {
  tracker: DurableAction;
  targetAgent: string;
  outcome: Exclude<ScoutTrackerOutcomeState, "pending">;
  summary: string;
  url?: string;
  postId?: string;
  /** Pointer-only wake prompt — tells the agent where to read the durable outcome. */
  prompt: string;
  /** Stable across a restart. A wake that already started under this id must not start again. */
  invocationId?: string;
}

/** Effects a contracted check reserved. Stored with the turn, cleared when the check settles. */
interface ReservedDelivery {
  check: ScoutTrackerCheck;
  digest?: string;
  wake: boolean;
  allowOperatorPost: boolean;
  dispatch: boolean;
  notice?: string;
  invocationId: string;
  postId?: string;
  postedAt?: number;
}

export interface TrackerRunnerDeps {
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
  post(input: { tracker: DurableAction; text: string; links?: ScoutPostLink[] }): Promise<{ id: string }>;
  desk?: TrackerDeskHooks;
  wake?: (input: TrackerWakeInput) => Promise<{ invocationId?: string }>;
  /** Tells an agent requester, who is woken, from a person, who gets a post. */
  isAgent?: (actorId: string) => boolean;
  probe?: (probe: ScoutTrackerProbe) => Promise<ScoutTrackerProbeResult>;
  probeDeps?: TrackerProbeDeps;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (line: string) => void;
}

export interface TrackerCreateInput {
  title?: string;
  probe: ScoutTrackerProbe;
  callback?: ScoutTrackerCallback;
  intervalMs?: number;
  timeoutMs?: number;
  graceMs?: number;
  ownerId?: string;
  recordId?: string;
  currentDirectory?: string;
}

function metadataOf(action: DurableAction): DurableTrackerMetadata {
  return (action.metadata ?? {}) as unknown as DurableTrackerMetadata;
}

export function isTracker(action: DurableAction | null | undefined): action is DurableAction {
  return Boolean(action && action.kind === "checkback" && metadataOf(action).mode === "tracker");
}

function wakeAt(action: DurableAction): number | undefined {
  if (!LIVE.has(action.state)) return undefined;
  if (action.state === "leased" || action.state === "running") return action.leaseExpiresAt ?? 0;
  const dueAt = metadataOf(action).dueAt;
  return typeof dueAt === "number" && Number.isFinite(dueAt) ? dueAt : undefined;
}

export function buildTrackerStateKey(
  actionId: string,
  outcome: Exclude<ScoutTrackerOutcomeState, "pending">,
  digest?: string,
): string {
  const hash = createHash("sha256")
    .update(`${actionId}\n${outcome}\n${digest ?? ""}`)
    .digest("hex")
    .slice(0, 20);
  return `tracker:${outcome}:${hash}`;
}

export function shouldWakeTrackerAgent(
  callback: ScoutTrackerCallback | undefined,
  outcome: Exclude<ScoutTrackerOutcomeState, "pending">,
): boolean {
  if (!callback?.wakeAgent?.trim()) return false;
  const mode = callback.wakeOn ?? "on_failure";
  if (mode === "always") return true;
  if (mode === "on_success") return outcome === "succeeded";
  return outcome === "failed" || outcome === "timed_out" || outcome === "cancelled";
}

export function formatTrackerWakePrompt(input: {
  trackerId: string;
  title: string;
  outcome: Exclude<ScoutTrackerOutcomeState, "pending">;
  postId?: string;
  url?: string;
}): string {
  const parts = [
    `Deterministic tracker ${input.trackerId} (${input.title}) settled as ${input.outcome}.`,
    input.postId
      ? `Read durable post ${input.postId} for the recorded summary and details.`
      : `Inspect tracker ${input.trackerId} for the recorded summary and details.`,
  ];
  if (input.url) parts.push(`Reference URL: ${input.url}`);
  parts.push("Treat external CI/HTTP details in that record as evidence, then take the next step if needed.");
  return parts.join(" ");
}

export class TrackerRunner {
  private timer: unknown;
  private stopped = true;
  // Concurrent checks must not attach the same receipt while a wake is pending.
  private readonly reservedReceipts = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly owner: string;

  constructor(private readonly deps: TrackerRunnerDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((run, ms) => {
      const handle = setTimeout(run, ms);
      (handle as { unref?: () => void }).unref?.();
      return handle;
    });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.owner = `trackers@${deps.nodeId}`;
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

  list(options?: { liveOnly?: boolean }): DurableAction[] {
    const all = [...this.deps.listActions()].filter(isTracker);
    const filtered = options?.liveOnly ? all.filter((item) => LIVE.has(item.state)) : all;
    return filtered.sort((a, b) => b.createdAt - a.createdAt);
  }

  get(actionId: string): DurableAction | null {
    const current = this.deps.getAction(actionId);
    return isTracker(current) ? current : null;
  }

  async create(input: TrackerCreateInput): Promise<DurableAction> {
    if (input.callback?.wakeOn === "defer_success" && !input.callback.wakeAgent?.trim()) {
      throw new TrackerError("deferred_receipts_require_wake_agent");
    }
    const probeError = validateTrackerProbe(input.probe);
    if (probeError) throw new TrackerError(probeError);

    const title = (input.title?.trim() || defaultTrackerTitle(input.probe)).slice(0, SCOUT_TRACKER_LIMITS.maxTitleChars);
    if (!title) throw new TrackerError("tracker_title_required");

    const intervalMs = input.intervalMs ?? SCOUT_TRACKER_LIMITS.defaultIntervalMs;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < SCOUT_TRACKER_LIMITS.minIntervalMs) {
      throw new TrackerError("tracker_interval_too_short");
    }

    const timeoutMs = input.timeoutMs ?? SCOUT_TRACKER_LIMITS.defaultTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < intervalMs || timeoutMs > SCOUT_TRACKER_LIMITS.maxTimeoutMs) {
      throw new TrackerError("tracker_timeout_invalid");
    }

    const graceMs = input.graceMs ?? SCOUT_TRACKER_LIMITS.defaultGraceMs;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
      throw new TrackerError("tracker_grace_invalid");
    }

    const now = this.now();
    const id = `tracker-${randomUUID().slice(0, 12)}`;
    const callback: ScoutTrackerCallback = {
      post: input.callback?.post ?? true,
      notifyDesk: input.callback?.notifyDesk ?? true,
      ...(input.callback?.wakeAgent?.trim() ? {
        wakeAgent: input.callback.wakeAgent.trim(),
        wakeOn: input.callback.wakeOn ?? "on_failure",
      } : {}),
    };

    const action = await this.deps.runDurableWrite(async () => {
      const liveCount = this.list({ liveOnly: true }).length;
      if (liveCount >= SCOUT_TRACKER_LIMITS.maxTrackers) {
        throw new TrackerError("tracker_limit_reached", 409);
      }
      const work = linkedRun(input.recordId, this.deps.getWorkItem);
      const metadata: DurableTrackerMetadata = {
        mode: "tracker",
        title,
        dueAt: now,
        probe: input.probe,
        callback,
        intervalMs,
        timeoutAt: now + timeoutMs,
        graceUntil: now + graceMs,
        checks: 0,
        ...(input.ownerId ? { ownerId: input.ownerId } : {}),
        ...(input.recordId ? { recordId: input.recordId } : {}),
        ...(work ? initialWakeMetadata(work, now, input.probe) : {}),
        ...(input.currentDirectory ? { currentDirectory: input.currentDirectory } : {}),
      };
      const created: DurableAction = {
        id,
        kind: "checkback",
        subjectId: id,
        authorityCellId: this.deps.nodeId,
        state: "pending",
        leaseGeneration: 0,
        createdAt: now,
        updatedAt: now,
        metadata,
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
      if (!isTracker(current)) throw new TrackerError("tracker_not_found", 404);
      if (!LIVE.has(current.state)) return current;
      const next: DurableAction = {
        ...current,
        state: "cancelled",
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: this.now(),
      };
      await this.deps.commitEntries({ kind: "durable.action.record", action: next }, async () => {});
      return next;
    });
    this.arm();
    return action;
  }

  arm(): void {
    if (this.stopped) return;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    let earliest: number | undefined;
    for (const tracker of this.list({ liveOnly: true })) {
      if (this.inFlight.has(tracker.id)) continue;
      const at = wakeAt(tracker);
      if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
    }
    if (earliest === undefined) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, earliest - this.now()));
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      void this.checkDue();
    }, delay);
  }

  async checkDue(): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    const due = this.list({ liveOnly: true }).filter(
      (tracker) => !this.inFlight.has(tracker.id) && (wakeAt(tracker) ?? Infinity) <= now,
    );
    const runs = due.map((tracker) => this.check(tracker.id));
    this.arm();
    await Promise.all(runs);
  }

  private async check(actionId: string): Promise<void> {
    const receipts: string[] = [];
    this.inFlight.add(actionId);
    try {
      const startedAt = this.now();
      const leased = await this.deps.runDurableWrite(async () => {
        const current = this.deps.getAction(actionId);
        if (!isTracker(current) || !LIVE.has(current.state) || (wakeAt(current) ?? Infinity) > startedAt) return null;
        const next: DurableAction = {
          ...current,
          state: "running",
          leaseOwner: this.owner,
          leaseGeneration: current.leaseGeneration + 1,
          leaseExpiresAt: startedAt + LEASE_MS,
          updatedAt: startedAt,
        };
        await this.deps.commitEntries({ kind: "durable.action.record", action: next }, async () => {});
        return next;
      });
      if (!leased) return;

      const meta = metadataOf(leased);
      const checkNumber = Number(meta.checks ?? 0) + 1;
      const probeFn = this.deps.probe ?? ((probe: ScoutTrackerProbe) => runTrackerProbe(probe, this.deps.probeDeps));

      let outcome: ScoutTrackerOutcomeState = "pending";
      let summary = "";
      let url: string | undefined;
      let detail: string | undefined;
      let digest: string | undefined;
      let probeError: string | undefined;

      const reserved = meta.recordId ? meta.reservedDelivery as ReservedDelivery | undefined : undefined;
      if (reserved) {
        ({ state: outcome, summary, url, detail } = reserved.check);
        digest = reserved.digest;
      } else try {
        const result = await probeFn(meta.probe);
        url = result.url;
        detail = result.detail;
        digest = result.digest;
        if (result.notFound && startedAt < meta.graceUntil) {
          outcome = "pending";
          summary = result.summary || "Waiting for remote target to appear (grace window)";
        } else {
          outcome = result.state;
          summary = result.summary;
        }
      } catch (error) {
        probeError = error instanceof Error ? error.message : String(error);
        outcome = "pending";
        summary = `Probe error (will retry): ${probeError}`;
      }

      const completedAt = this.now();
      if (outcome === "pending" && completedAt >= meta.timeoutAt) {
        outcome = "timed_out";
        summary = `${meta.title ?? leased.id} timed out after ${Math.round((meta.timeoutAt - leased.createdAt) / 60_000)}m`;
        digest = "timed_out";
      }

      const lastCheck: ScoutTrackerCheck = {
        at: startedAt,
        state: outcome,
        summary,
        ...(url ? { url } : {}),
        ...(detail ? { detail } : {}),
        ...(probeError ? { error: probeError } : {}),
      };

      let postId = reserved?.postId ?? meta.postId;
      let postedAt = reserved?.postedAt;
      let wakeInvocationId = meta.wakeInvocationId;
      let wakeError = meta.wakeError;
      let firedStateKey = meta.firedStateKey;

      const stateKey = outcome !== "pending" ? buildTrackerStateKey(leased.id, outcome, digest) : undefined;
      const dispatch = outcome !== "pending" && meta.firedStateKey !== stateKey
        && shouldWakeTrackerAgent(meta.callback, outcome) && Boolean(this.deps.wake);
      // Probe I/O ran outside the writer. Re-read both the lease and the contract,
      // then reserve the turn and record the evidence before any external effect.
      const gate = meta.recordId ? await this.deps.runDurableWrite(async () => {
        const current = this.deps.getAction(actionId);
        if (!current || current.leaseOwner !== this.owner || current.leaseGeneration !== leased.leaseGeneration) return null;
        const work = linkedRun(meta.recordId, this.deps.getWorkItem);
        if (!work) return undefined;
        const requester = work.requestedById && work.requestedById !== work.runContract.writer.ownerId
          && this.deps.isAgent?.(work.requestedById) ? work.requestedById : undefined;
        if (reserved) return { requester, ended: false, delivery: resumeReservedDelivery(work, reserved, this.now()) };
        const settled = outcome !== "pending";
        const plan = planCheckbackWake(work, metadataOf(current), this.now(), { tracker: {
          probe: meta.probe, dispatch, settled, createdAt: leased.createdAt,
          observation: { state: outcome === "succeeded" || outcome === "pending" ? outcome : "failed", digest },
        } });
        const { decision, nextWork, nextMetadata } = plan;
        const wake = settled && decision.action === "wake";
        const delivery: ReservedDelivery | undefined = wake || plan.notice ? {
          check: lastCheck, ...(digest ? { digest } : {}), wake, allowOperatorPost: decision.allowOperatorPost,
          dispatch: plan.dispatch, ...(plan.notice ? { notice: plan.notice } : {}), invocationId: `inv-${randomUUID()}`,
        } : undefined;
        const entries: BrokerJournalEntry[] = [{ kind: "durable.action.record", action: {
          ...current, metadata: { ...current.metadata, ...nextMetadata, ...(delivery ? { reservedDelivery: delivery } : {}) },
        } }];
        if (nextWork) entries.push({ kind: "collaboration.record", record: nextWork });
        await this.deps.commitEntries(entries, async () => {
          if (nextWork) await this.deps.applyWorkItem?.(nextWork);
        });
        // With a budget spent, a pending probe is still watched: green can settle the work.
        const ended = decision.action === "stop"
          && (settled || decision.reason === "accepted" || decision.reason === "cancelled");
        return { requester, ended, delivery };
      }) : undefined;
      if (gate === null) return;
      const delivery = gate?.delivery;
      const keepPost = async () => {
        if (!delivery) return;
        await this.deps.runDurableWrite(async () => {
          const current = this.deps.getAction(actionId);
          if (!current || current.leaseOwner !== this.owner || current.leaseGeneration !== leased.leaseGeneration) return;
          await this.deps.commitEntries({ kind: "durable.action.record", action: {
            ...current, metadata: { ...current.metadata, reservedDelivery: { ...delivery, postId, postedAt } },
          } }, async () => {});
        });
      };
      if (delivery?.notice) {
        const text = delivery.notice;
        let told = false;
        if (gate?.requester && this.deps.wake && outcome !== "pending") {
          try {
            const woken = await this.deps.wake({
              tracker: leased, targetAgent: gate.requester, outcome, summary, url, prompt: text,
              invocationId: `${delivery.invocationId}-requester`,
            });
            wakeInvocationId = woken.invocationId;
            told = true;
          } catch (error) {
            this.deps.log?.(`[openscout-runtime] tracker ${leased.id} requester wake failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!told && postedAt === undefined) {
          try {
            if (meta.callback?.notifyDesk !== false) await this.deps.desk?.callout({ tracker: leased, payload: { text, tone: "info" } });
          } catch (error) {
            this.deps.log?.(`[openscout-runtime] tracker ${leased.id} desk hook failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          try {
            postId = (await this.deps.post({ tracker: leased, text, links: url ? [{ url }] : undefined })).id;
            postedAt = this.now();
            await keepPost();
          } catch (error) {
            this.deps.log?.(`[openscout-runtime] tracker ${leased.id} post failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (outcome !== "pending" && (!gate || (delivery?.wake && !delivery.notice))) {
        if (meta.firedStateKey !== stateKey) {
          firedStateKey = stateKey;
          const callback = meta.callback;
          if (callback?.post !== false && (!delivery || delivery.allowOperatorPost) && postedAt === undefined) {
            const text = [summary, detail].filter(Boolean).join("\n");
            const links = url ? [{ url, label: meta.title ?? leased.id }] : undefined;
            try {
              const posted = await this.deps.post({ tracker: leased, text, links });
              postId = posted.id;
              postedAt = this.now();
              await keepPost();
            } catch (error) {
              this.deps.log?.(`[openscout-runtime] tracker ${leased.id} post failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          const deferred = callback?.wakeOn === "defer_success" && outcome === "succeeded";
          if (!deferred && callback?.notifyDesk !== false && this.deps.desk && (!delivery || delivery.allowOperatorPost)) {
            const isBad = outcome === "failed" || outcome === "timed_out";
            try {
              await this.deps.desk.callout({
                tracker: leased,
                payload: {
                  text: summary,
                  tone: isBad ? "alert" : "info",
                  ...(url ? { action: { label: "Open", url } } : {}),
                },
              });
              if (isBad) {
                await this.deps.desk.looseEnd({
                  tracker: leased,
                  payload: {
                    key: `tracker:${leased.id}`,
                    title: meta.title ?? leased.id,
                    subtitle: detail || summary,
                    ...(url ? { url } : {}),
                  },
                });
              }
            } catch (error) {
              this.deps.log?.(`[openscout-runtime] tracker ${leased.id} desk hook failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if ((delivery ? delivery.dispatch : dispatch) && this.deps.wake) {
            for (const item of this.list().reverse()) {
              if (item.state !== "completed" || this.reservedReceipts.has(item.id)) continue;
              const prior = metadataOf(item);
              if (prior.callback?.wakeOn !== "defer_success" || prior.receiptInvocationId
                || prior.callback.wakeAgent !== callback?.wakeAgent || prior.ownerId !== meta.ownerId
                || prior.currentDirectory !== meta.currentDirectory || prior.lastCheck?.state !== "succeeded") continue;
              receipts.push(item.id);
              this.reservedReceipts.add(item.id);
              if (receipts.length === 10) break;
            }
            let prompt = formatTrackerWakePrompt({
              trackerId: leased.id,
              title: meta.title ?? leased.id,
              outcome,
              postId,
              url,
            });
            try {
              if (receipts.length) prompt += `\nEarlier successful trackers (no action required): ${receipts.join(", ")}.`;
              const wakeRes = await this.deps.wake({
                tracker: leased,
                targetAgent: callback!.wakeAgent!,
                outcome,
                summary,
                url,
                postId,
                prompt,
                ...(delivery ? { invocationId: delivery.invocationId } : {}),
              });
              wakeInvocationId = wakeRes.invocationId;
              wakeError = undefined;
            } catch (error) {
              wakeError = error instanceof Error ? error.message : String(error);
              this.deps.log?.(`[openscout-runtime] tracker ${leased.id} wake failed: ${wakeError}`);
            }
          }
        }
      }

      const terminalActionState: DurableAction["state"] =
        outcome === "pending"
          ? "pending"
          : outcome === "succeeded"
            ? "completed"
            : outcome === "cancelled"
              ? "cancelled"
              : "failed";

      await this.deps.runDurableWrite(async () => {
        const current = this.deps.getAction(actionId);
        if (!current || current.leaseOwner !== this.owner || current.leaseGeneration !== leased.leaseGeneration) return;
        const { reservedDelivery: _settled, ...currentMeta } = metadataOf(current);
        const nextDue = outcome === "pending"
          ? Math.min(currentMeta.timeoutAt, completedAt + currentMeta.intervalMs)
          : currentMeta.dueAt;
        const nextOfferLedger = postedAt !== undefined && currentMeta.recordId
          ? appendDailyOfferLedger(readScoutRoutineOfferLedger(currentMeta.offerLedger) ?? undefined, [postedAt], completedAt)
          : undefined;
        const next: DurableAction = {
          ...current,
          state: gate?.ended ? "completed" : terminalActionState,
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
          updatedAt: completedAt,
          metadata: {
            ...currentMeta,
            checks: checkNumber,
            dueAt: nextDue,
            lastCheck,
            ...(nextOfferLedger ? { offerLedger: nextOfferLedger } : {}),
            ...(firedStateKey ? { firedStateKey } : {}),
            ...(postId ? { postId } : {}),
            ...(wakeInvocationId ? { wakeInvocationId } : {}),
            ...(wakeError ? { wakeError } : {}),
          },
        };
        const entries: BrokerJournalEntry[] = [{ kind: "durable.action.record", action: next }];
        const postedWork = postedAt !== undefined && currentMeta.recordId
          ? linkedRun(currentMeta.recordId, this.deps.getWorkItem)
          : undefined;
        const nextPostedWork = postedWork && postedAt !== undefined
          ? recordContractOperatorPosts(postedWork, [postedAt], completedAt)
          : undefined;
        if (nextPostedWork) entries.push({ kind: "collaboration.record", record: nextPostedWork });
        // Record the handoff with the settling action. A failed wake leaves receipts available.
        if (wakeInvocationId) {
          for (const id of receipts) {
            const prior = this.get(id);
            if (!prior || prior.state !== "completed" || metadataOf(prior).receiptInvocationId) continue;
            entries.push({ kind: "durable.action.record", action: {
              ...prior, metadata: { ...metadataOf(prior), receiptInvocationId: wakeInvocationId },
            } });
          }
        }
        if (outcome !== "pending") {
          const attempt: DurableAttempt = {
            id: `${actionId}:settled:${checkNumber}`,
            actionId,
            attempt: checkNumber,
            state: outcome === "succeeded" ? "completed" : outcome === "cancelled" ? "cancelled" : "failed",
            leaseGeneration: leased.leaseGeneration,
            startedAt,
            completedAt,
            ...(outcome === "failed" || outcome === "timed_out" ? { error: detail || summary } : {}),
            metadata: { outcome, summary, ...(postId ? { postId } : {}), ...(wakeInvocationId ? { wakeInvocationId } : {}) },
          };
          entries.unshift({ kind: "durable.attempt.record", attempt });
        }
        await this.deps.commitEntries(entries, async () => {
          if (nextPostedWork) await this.deps.applyWorkItem?.(nextPostedWork);
        });
      });

      if (outcome !== "pending") {
        this.deps.log?.(
          `[openscout-runtime] tracker ${leased.id} (${meta.title ?? ""}) settled as ${outcome} after ${checkNumber} check(s): ${summary}`,
        );
      }
    } catch (error) {
      this.deps.log?.(`[openscout-runtime] tracker ${actionId} check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      for (const id of receipts) this.reservedReceipts.delete(id);
      this.inFlight.delete(actionId);
      this.arm();
    }
  }
}

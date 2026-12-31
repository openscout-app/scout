import type { MessageRecord, VercelBoardLeadStatus, VercelBoardPlanLineage } from "@openscout/protocol";
import { VercelBoardDeliveryRefusedError } from "./delivery-refusal.js";
import type { VercelBoardMirror, VercelBoardPlanEventRow } from "./mirror.js";
import { vercelBoardScopedId } from "./projection.js";
import type { VercelBoardLeadRow, VercelBoardPendingNotice, VercelBoardStore } from "./store.js";

/** The task events a lead hears about: an end, a wait on the operator, and the operator's answer. */
export const VERCEL_BOARD_LEAD_KINDS = new Set(["completed", "failed", "canceled", "blocked", "unblocked"]);
const BATCH = 50;
/** The last line of the notice that closes a plan. */
export const VERCEL_BOARD_PLAN_ENDED = "Every task in the plan has ended.";

export function formatVercelBoardLeadEvent(event: VercelBoardPlanEventRow): string {
  const name = `Task ${event.taskId} "${event.title.replace(/"/g, "'")}"`;
  if (event.kind === "completed") return `- ${name} completed${event.detail.result ? `. Result: ${event.detail.result.slice(0, 500)}` : "."}`;
  if (event.kind === "failed") return `- ${name} failed${event.detail.reason ? `: ${event.detail.reason.slice(0, 500)}` : "."} Tasks that need it stay waiting.`;
  if (event.kind === "canceled") return `- ${name} was canceled.`;
  if (event.kind === "blocked") return `- ${name} waits on the operator${event.detail.reason ? `: ${event.detail.reason.slice(0, 500)}` : "."} The operator answers it; do not answer it yourself.`;
  return `- ${name}: the operator answered, and it is moving again.`;
}

export interface VercelBoardLeadNotice {
  requestId: string;
  lead: string;
  planId: string;
  channel: string;
  lineage?: VercelBoardPlanLineage;
  /** Empty when an earlier notice told every event but not that the plan ended. */
  events: VercelBoardPlanEventRow[];
  counts: VercelBoardLeadStatus["tasks"];
  done: boolean;
}

/** What the runtime's receipts say became of a notice. Unknown: it may have reached the lead. */
export type VercelBoardNoticeOutcome =
  | { state: "absent" | "refused" | "unknown" }
  | { state: "accepted"; message: MessageRecord };

interface VercelBoardLeadDeps {
  connectionId: string;
  store: VercelBoardStore;
  mirror: VercelBoardMirror;
  /** Whether the swarm is on for a channel. Off, the lead is not told. */
  swarm(channel: string): boolean;
  /** Whether a lead is told by delivery. The operator reads the board. */
  reaches(lead: string): boolean;
  /** Write the request that tells the lead. Sends nothing. */
  compose(notice: VercelBoardLeadNotice): Promise<VercelBoardPendingNotice["request"]>;
  /** Send a saved notice. Throws VercelBoardDeliveryRefusedError when the runtime answered no; any other throw leaves the outcome open. */
  send(notice: VercelBoardPendingNotice): Promise<void>;
  /** What became of a request. `close` first stops one that never ran from ever running. */
  outcome(requestId: string, options: { close: boolean }): Promise<VercelBoardNoticeOutcome>;
}

/**
 * The lead loop: one per connection. For each plan the operator made through
 * Scout, it reads the plan's task events after its cursor and tells the plan's
 * lead about each end, each wait on the operator, and each answer. It wakes
 * on feed events and on the custody sweep. One pass runs at a time; a wake
 * during a pass runs one more after it, so an event that lands while the lead
 * is being told is told next.
 *
 * Each notice is saved with its lead and its exact request before it is sent,
 * and the cursor moves only when the runtime takes it. Until then a retry, or
 * a restart, repeats that request, whose receipt makes it one delivery; newer
 * events wait for the next notice. A new lead gets those events under a new
 * request, and only once the old one is known not to have arrived.
 */
export class VercelBoardLead {
  private running: Promise<void> | null = null;
  private again = false;
  private checkedBacklog = false;

  constructor(private readonly deps: VercelBoardLeadDeps) {}

  pass(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do { this.again = false; await this.passOnce(); } while (this.again);
      } finally { this.running = null; }
    })();
    return this.running;
  }

  idle(): Promise<void> { return this.running ?? Promise.resolve(); }

  status(): VercelBoardLeadStatus[] {
    return this.deps.store.plans(this.deps.connectionId).map(row => this.statusOf(row));
  }

  statusFor(row: VercelBoardLeadRow): VercelBoardLeadStatus {
    return this.statusOf(row);
  }

  private statusOf(row: VercelBoardLeadRow): VercelBoardLeadStatus {
    return {
      planId: row.planId, channel: row.channel, lead: row.lead,
      ...(row.lineage ? { lineage: row.lineage } : {}),
      cursor: row.cursor,
      tasks: this.deps.mirror.planCounts(this.deps.connectionId, row.planId), done: row.done,
      ...(row.lastNoticeAt ? { lastNoticeAt: row.lastNoticeAt } : {}), ...(row.lastError ? { lastError: row.lastError } : {}),
    };
  }

  private async passOnce(): Promise<void> {
    const { connectionId, store } = this.deps;
    // Repair an old close that raced a feed read before the upgrade.
    // Subsequent reads reopen affected plans in the feed transaction.
    if (!this.checkedBacklog) {
      store.reopenPlansWithUnreadEvents(connectionId);
      this.checkedBacklog = true;
    }
    for (const { planId, done } of store.plans(connectionId)) {
      if (done) continue;
      // Telling one lead takes time, and the operator may name another meanwhile: read each plan when its turn comes.
      const row = store.plan(connectionId, planId);
      if (!row || row.done || !this.deps.swarm(row.channel)) continue;
      try { await this.follow(row); }
      catch (error) { store.updatePlan(connectionId, planId, { lastError: reasonOf(error) }); }
    }
  }

  /** Send a plan's next notice, or finish the one it has. */
  private async follow(row: VercelBoardLeadRow): Promise<void> {
    const { connectionId, store, mirror } = this.deps;
    const { planId, pending } = row;
    const lead = row.lead && this.deps.reaches(row.lead) ? row.lead : null;
    if (pending && lead && !await this.replaceable(planId, pending, lead)) return;

    // One event past the batch says whether this is the last batch.
    const page = mirror.planEvents(connectionId, planId, row.cursor, BATCH + 1);
    const events = page.slice(0, BATCH);
    const more = page.length > BATCH;
    const counts = mirror.planCounts(connectionId, planId);
    const done = counts.open === 0 && counts.blocked === 0 && counts.completed + counts.failed > 0;
    if (!events.length) {
      if (done || pending) store.updatePlanAsRead(connectionId, row, { pending: null, ...(done ? { done: true } : {}) });
      return;
    }
    const through = events[events.length - 1].seq;
    // The last batch of a finished plan closes it; an earlier batch leaves more to read.
    const finished = done && !more;
    let heard = events.filter(event => VERCEL_BOARD_LEAD_KINDS.has(event.kind));
    if (!heard.length || !lead) {
      if (!store.updatePlanAsRead(connectionId, row, { cursor: through, pending: null, ...(finished ? { done: true } : {}) }) || more) this.again = true;
      return;
    }

    // The first request for these events is named by where they start. Take the first name the receipts have not
    // seen, and leave out what an accepted one already told: an older build, or a lost write, kept no notice here.
    let requestId = pending ? nextRequestId(pending.request.requestId)
      : vercelBoardScopedId("vercel-board-lead", connectionId, planId, String(events[0].seq));
    let ended = false;
    for (;;) {
      const earlier = await this.deps.outcome(requestId, { close: false });
      if (earlier.state === "absent") break;
      if (earlier.state === "unknown") throw unknownOutcome(lead);
      if (earlier.state === "accepted") {
        const told = toldBy(earlier.message, heard);
        heard = heard.slice(told.events);
        ended = told.ended;
      }
      requestId = nextRequestId(requestId);
    }
    if (!heard.length && (ended || !finished)) {
      store.updatePlanAsRead(connectionId, row, { cursor: through, pending: null, lastError: null });
      this.again = true;
      return;
    }

    const request = await this.deps.compose({
      requestId, lead, planId, channel: row.channel, ...(row.lineage ? { lineage: row.lineage } : {}), events: heard, counts, done: finished,
    });
    const notice: VercelBoardPendingNotice = { lead, through, request };
    // The lead may have changed while this was written. Then nothing is sent, and the next pass writes it for the new one.
    if (!store.updatePlanAsRead(connectionId, row, { pending: notice })) { this.again = true; return; }
    await this.send(planId, notice);
  }

  /**
   * Deal with a notice already saved. True when it did not arrive and never
   * will, so its events may go out under a new request.
   */
  private async replaceable(planId: string, pending: VercelBoardPendingNotice, lead: string): Promise<boolean> {
    const same = pending.lead === lead;
    if (same && !pending.reassigned) {
      // Its receipt holds the refusal, so asking again changes nothing. The operator names a lead to go on.
      if (!pending.refused) await this.send(planId, pending);
      return false;
    }
    if (pending.refused) return true;
    // The notice belongs to a lead the operator replaced: read its receipt, never send it.
    const { state } = await this.deps.outcome(pending.request.requestId, { close: true });
    if (state === "refused" || state === "absent") return true;
    if (state === "accepted") this.settled(planId, pending);
    else if (same) await this.send(planId, pending);
    else throw unknownOutcome(pending.lead);
    return false;
  }

  private async send(planId: string, notice: VercelBoardPendingNotice): Promise<void> {
    try { await this.deps.send(notice); }
    catch (error) {
      if (!(error instanceof VercelBoardDeliveryRefusedError)) throw error;
      this.settled(planId, notice, reasonOf(error));
      return;
    }
    this.settled(planId, notice);
  }

  /** Record the answer, then look at the plan again: for what came after, for its end, or for a lead named meanwhile. */
  private settled(planId: string, notice: VercelBoardPendingNotice, refusal?: string): void {
    this.deps.store.settleNotice(this.deps.connectionId, planId, notice.request.requestId, refusal);
    this.again = true;
  }
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);
const nextRequestId = (requestId: string): string => vercelBoardScopedId("vercel-board-lead", requestId, "next");
const unknownOutcome = (lead: string): Error =>
  new Error(`request_outcome_unknown: an earlier notice to lead ${lead} may have arrived, so it is not sent again and later ones wait for its receipt`);

/** How many of these events, oldest first, an accepted notice told, and whether it closed the plan. */
function toldBy(message: MessageRecord, heard: VercelBoardPlanEventRow[]): { events: number; ended: boolean } {
  const lines = message.body.trimEnd().split("\n");
  const count = message.metadata?.vercelBoardEventCount;
  const ended = lines.at(-1) === VERCEL_BOARD_PLAN_ENDED;
  let row = lines.findIndex(line => line.startsWith("- Task "));
  if (row < 0) return { events: 0, ended };
  // Older notices have no count. A result or reason may itself quote a task.
  // Step past the entire rendered event, including its embedded newlines.
  // Only the task ID is stable if the title was edited after delivery.
  let events = 0;
  while (row < lines.length - 2 && (typeof count !== "number" || events < count)) {
    const event = heard[events];
    if (!event || !lines[row].startsWith(`- Task ${event.taskId} "`)) break;
    row += formatVercelBoardLeadEvent(event).split("\n").length;
    events++;
  }
  return { events, ended };
}

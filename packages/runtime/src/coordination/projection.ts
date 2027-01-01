import { createHash } from "node:crypto";
import {
  computeSwarmBackEdges, computeUnmetWorkNeeds, flightFinishedForReady, inferExecutionMode,
  isValidWorkloadId, sessionTaskHeadline, taskReadyOf, taskSubjectOf, workClaimOf, workRevisionOf, workSwarmNodeOf, workSwarmRootOf,
  type A2APendingApprovalRecord, type CoordinationBase, type CoordinationChat,
  type CoordinationDecision, type CoordinationFlight, type CoordinationItem, type CoordinationMapNode,
  type CoordinationScope, type CoordinationWorkload, type InvocationRequest, type OperatorCardView, type QuestionRecord,
  type WorkCounts, type WorkItemRecord, type WorkRollup,
} from "@openscout/protocol";
import { invocationWorkId, newestWorkFlight } from "../broker-failed-work.js";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineReaderPool } from "../spine/reader.js";
import type { PeerMirrorRow, SpinePeerMirror } from "../spine/peer-mirror.js";
import type { LiveSet } from "./live-set.js";
import { Sources, TOP, type Chunk, type Row, type Run } from "./sources.js";

export type Inputs = {
  reader: SpineReaderPool;
  mirror: SpinePeerMirror;
  db: ControlPlaneSqliteDatabase;
  peers: () => Set<string>;
  approvals: () => A2APendingApprovalRecord[];
  /** Committed spine, collaboration and access changes. Other inputs can
   * still change silently, including approvals and peer progress. */
  subscribe?: (changed: () => void, scope?: "auxiliary") => () => void;
  operator: string;
};
export type Scope = CoordinationScope & { projectId?: string; chatRef?: string; rootRef?: string };
export type Item = CoordinationBase | CoordinationMapNode;
export type Filters = Record<string, string>;
type Hop = CoordinationFlight["hops"][number];

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}
function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 512) : undefined;
}
function number(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}
function workload(meta: Row): CoordinationWorkload | undefined {
  const budget = { ...meta, ...object(meta.workload), ...object(meta.workloadBudget) };
  const workloadId = budget.workloadId ?? budget.a2aWorkloadId;
  if (!isValidWorkloadId(workloadId)) return;
  return { workloadId, compartmentId: text(budget.compartmentId), maxFanOut: number(budget.maxFanOut),
    maxPostRate: number(budget.maxPostRate), allowedEgress: Array.isArray(budget.allowedEgress)
      ? strings(budget.allowedEgress).filter(v => /^[a-z0-9.*:_-]{1,200}$/i.test(v)) : undefined };
}
function append<T>(groups: Map<string, T[]>, id: string, item: T) {
  if (!groups.has(id)) groups.set(id, []);
  groups.get(id)!.push(item);
}
const VALID_RUN = new Set(["queued", "waking", "running", "waiting", "completed", "failed", "cancelled"]);

export function rowBase(row: Item) { return "item" in row ? row.item : row; }
/** Newest first; the ref breaks ties so every reader sees one order. */
export function ordered(a: Item, b: Item) {
  const x = rowBase(a), y = rowBase(b);
  return y.updatedAt - x.updatedAt || (x.ref < y.ref ? 1 : x.ref > y.ref ? -1 : 0);
}
/** Versions hash only rows a reader receives, once, when a page first returns them. */
export function versioned(row: CoordinationBase) {
  if (!row.version) row.version = digest(row);
  return row;
}

/** What a rollup counts of one item. */
export type Branch = Matched & Pick<CoordinationItem, "group" | "parentRef"> & { failed: boolean };
export function branch({ ref, reach, authority, source, executionMode, group, parentRef, sourceState, waitingOn }: CoordinationItem): Branch {
  return { ref, reach, authority, source, executionMode, group, parentRef,
    failed: sourceState === "failed" || waitingOn?.kind === "failed_run" };
}

/** Count each descendant once, bottom-up. Cyclic legacy parents cannot recurse forever. */
function rollups(nodes: Branch[]) {
  const byRef = new Map(nodes.map(n => [n.ref, n]));
  const totals = new Map<string, WorkRollup>();
  const pending = new Map<string, number>();
  for (const { parentRef } of nodes) if (parentRef) pending.set(parentRef, (pending.get(parentRef) ?? 0) + 1);
  const queue = nodes.filter(n => !pending.has(n.ref));
  for (const node of queue) {
    const parent = node.parentRef && byRef.get(node.parentRef);
    if (!parent) continue;
    const own = totals.get(node.ref);
    const total = totals.get(parent.ref) ?? { childCount: 0, activeCount: 0, blockedCount: 0, failedCount: 0 };
    total.childCount += 1 + (own?.childCount ?? 0);
    total.activeCount += Number(node.group === "working" || node.group === "yours") + (own?.activeCount ?? 0);
    total.blockedCount += Number(node.group === "blocked") + (own?.blockedCount ?? 0);
    total.failedCount += Number(node.failed) + (own?.failedCount ?? 0);
    totals.set(parent.ref, total);
    const left = pending.get(parent.ref)! - 1;
    pending.set(parent.ref, left);
    if (!left) queue.push(parent);
  }
  return { totals, complete: queue.length === nodes.length };
}

/** The fields of a row that a filter reads beyond its scope. */
export type Matched = Pick<CoordinationBase, "ref" | "reach" | "authority" | "source" | "executionMode">;
export function matches(context: Scope | undefined, filters: Filters, row: Matched) {
  return Object.entries(filters).every(([key, value]) => {
    switch (key) {
      case "reach": case "authority": case "source": case "executionMode": return row[key] === value;
      case "compartmentId": case "missionId": case "conversationId": case "projectId": case "chatRef":
        return context?.[key] === value;
      case "rootRef": return row.ref === value || context?.rootRef === value || ("workRef" in row && row.workRef === value);
      default: return true;
    }
  });
}

/**
 * Shared joins for one build. It loads only the records a surface asks for,
 * plus the records those reference, in batches. It never reads a table whole.
 */
export class Model {
  readonly src: Sources;
  readonly local: string;
  readonly peers: Set<string>;
  readonly operator: string;
  readonly scopes = new Map<string, Scope>();
  readonly decisions: CoordinationDecision[] = [];
  partial = false;
  /** Refs of the items, and ids of the asks, that made this view partial. */
  readonly doubts = new Set<string>();
  expires = Infinity;
  private readonly work: Record<string, WorkItemRecord> = Object.create(null);
  private readonly absent = new Set<string>();
  private readonly asks = new Map<string, InvocationRequest>();
  private readonly linked = new Map<string, InvocationRequest[]>();
  private readonly linkedLoaded = new Set<string>();
  private readonly runs = new Map<string, Run[]>();
  private readonly hops = new Map<string, Hop[]>();
  private readonly chats = new Set<string>();
  private readonly chatsChecked = new Set<string>();
  private readonly shows = new Set<string>();
  private readonly showsChecked = new Set<string>();
  private readonly loops = new Map<string, Set<string>>();
  /** Every member of the swarms read so far, finished ones too, by its root. */
  readonly swarmOf = new Map<string, string>();
  private readonly synced = new Map<string, boolean>();
  /** Items already built, by work item or ask: a second feed that reaches one reuses it. */
  private readonly built = new Map<string, CoordinationMapNode>();

  constructor(readonly input: Inputs, readonly now: number) {
    this.src = new Sources(input.reader, input.db, input.mirror);
    this.local = input.reader.head().nodeId;
    this.peers = input.peers();
    this.operator = input.operator;
  }

  ref(kind: string, id: string, node = this.local, source = "scout") {
    return Buffer.from(JSON.stringify([source, node, kind, id])).toString("base64url");
  }
  workRef(id: string) { return this.ref("work", id); }

  base(kind: string, id: string, updatedAt: number, node = this.local, ask?: InvocationRequest, meta: Row = {}): CoordinationBase {
    const outside = Boolean(ask?.metadata?.a2aEdgeTaskId || ask?.metadata?.a2aCallerPrincipalId);
    const target = ask?.targetNodeId ?? node;
    const budget = workload({ ...meta, ...ask?.metadata });
    return { ref: this.ref(kind, id, node), source: "scout", authorityNodeId: node,
      reach: outside ? "outside" : target === this.local ? "this_host" : this.peers.has(target) ? "my_hosts" : "outside",
      authority: node === this.local ? "owner" : "observe", executionMode: budget ? "workload" : ask
        ? inferExecutionMode({ explicit: ask.execution?.executionMode, workload: ask.execution?.workload }) : null,
      workload: budget, version: "", updatedAt, actions: [], stale: false };
  }
  index(row: CoordinationBase, meta: Row, conversationId?: string, rootRef?: string) {
    this.scopes.set(row.ref, { conversationId, reach: row.reach, rootRef, projectId: text(meta.projectId),
      compartmentId: row.workload?.compartmentId ?? text(meta.compartmentId), missionId: text(meta.missionId),
      chatRef: conversationId ? this.ref("conversation", conversationId, row.authorityNodeId ?? this.local) : undefined });
  }
  /** A peer's rows are stale until its mirror finishes a full sync. */
  stale(node: string) {
    if (!this.synced.has(node)) this.synced.set(node, this.input.mirror.readCursor(node)?.synced === true);
    const stale = !this.synced.get(node);
    if (stale) this.partial = true;
    return stale;
  }

  private doubt(id: string) {
    this.partial = true;
    this.doubts.add(id);
  }

  private showRefs(meta: Row) {
    const show = taskSubjectOf(meta.subject);
    return show && this.shows.has(show.showId) ? [this.ref("show", show.showId)] : [];
  }
  private loadShows(metas: Row[]) {
    const ids = metas.flatMap(meta => taskSubjectOf(meta.subject)?.showId ?? []).filter(id => !this.showsChecked.has(id));
    for (const id of ids) this.showsChecked.add(id);
    for (const id of this.src.shows(ids)) this.shows.add(id);
  }
  private loadChats(ids: (string | undefined)[]) {
    const wanted = ids.filter((id): id is string => !!id && !this.chatsChecked.has(id));
    for (const id of wanted) this.chatsChecked.add(id);
    for (const row of this.src.conversationsById(wanted)) this.chats.add(String(row.id));
  }
  loadWork(ids: Iterable<string>) {
    const wanted = [...ids].filter(id => id && !this.work[id] && !this.absent.has(id));
    for (const record of this.src.records(wanted)) if (record.kind === "work_item") this.work[record.id] = record;
    for (const id of wanted) if (!this.work[id]) this.absent.add(id);
  }
  addWork(records: WorkItemRecord[]) {
    for (const record of records) this.work[record.id] ??= record;
  }
  addAsks(asks: InvocationRequest[]) {
    for (const ask of asks) if (!this.asks.has(ask.id)) this.asks.set(ask.id, ask);
  }
  loadAsks(ids: Iterable<string>) {
    this.addAsks(this.src.invocations([...ids].filter(id => !this.asks.has(id))));
  }
  getAsk(id: string) { return this.asks.get(id); }
  getWork(id: string) { return this.work[id]; }
  private loadLinked(workIds: string[]) {
    const wanted = workIds.filter(id => !this.linkedLoaded.has(id));
    for (const id of wanted) { this.linkedLoaded.add(id); this.linked.set(id, []); }
    const asks = this.src.invocationsByWork(wanted);
    this.addAsks(asks);
    for (const ask of asks.map(a => this.asks.get(a.id)!)) {
      const id = invocationWorkId(ask);
      const group = id && this.linked.get(id);
      if (group && !group.some(a => a.id === ask.id)) group.push(ask);
    }
  }
  /** Every flight of each ask, so the newest generation and Ready are exact. */
  loadRuns(askIds: Iterable<string>) {
    const wanted = [...new Set(askIds)].filter(id => !this.runs.has(id));
    if (!wanted.length) return;
    for (const id of wanted) { this.runs.set(id, []); this.hops.set(id, []); }
    for (const run of this.src.flightsByInvocation(wanted)) {
      if (!VALID_RUN.has(run.state)) { this.doubt(run.invocationId); continue; }
      this.runs.get(run.invocationId)?.push(run);
    }
    // One order for every reader: generation, then ID, newest first.
    for (const id of wanted) this.runs.get(id)!.sort((a, b) => (b.generation ?? 0) - (a.generation ?? 0) || (a.id < b.id ? 1 : -1));
    const deliveries = this.src.deliveries(wanted).filter(d => d.invocationId);
    const attempts = this.src.attempts(deliveries.map(d => d.id));
    for (const d of deliveries) {
      const submission = object(d.metadata?.peerSubmission).status;
      append(this.hops, d.invocationId!, { deliveryId: d.id, nodeId: d.targetNodeId, status: d.status, attempts: attempts.get(d.id) ?? 0,
        submission: submission === "unknown" || submission === "peer_acked" ? submission : undefined,
        nextAttemptAt: number(d.nextAttemptAt ?? d.metadata?.nextAttemptAt) });
    }
  }
  /** Every ask that names this work item, as loaded with it. */
  asksOf(workId: string) { return this.linked.get(workId) ?? []; }
  runsOf(askId: string) { return this.runs.get(askId) ?? []; }
  hopsOf(askId: string) { return this.hops.get(askId) ?? []; }

  /**
   * Swarm loops need the complete sibling set of each root: its task list and
   * its children. Never whatever else is loaded, or a loop would depend on
   * which page read it.
   */
  private loadLoops(roots: string[]) {
    const wanted = roots.filter(root => !this.loops.has(root));
    if (!wanted.length) return;
    this.loadWork(wanted);
    const children = this.src.children(wanted);
    this.addWork(children);
    this.loadWork(wanted.flatMap(root => workSwarmRootOf(this.work[root])?.taskWorkIds ?? []));
    const siblings = new Map<string, string[]>(wanted.map(root => [root, []]));
    for (const { id, parentId } of children) siblings.get(parentId!)?.push(id);
    for (const [root, ids] of siblings) {
      const graph = new Map<string, { needs: string[] }>();
      for (const id of [...workSwarmRootOf(this.work[root])?.taskWorkIds ?? [], ...ids.sort()]) {
        const node = workSwarmNodeOf(this.work[id]);
        if (node?.rootWorkId !== root || graph.has(id)) continue;
        graph.set(id, node);
        this.swarmOf.set(id, root);
      }
      this.loops.set(root, computeSwarmBackEdges(graph));
    }
  }
  rootOf(w?: WorkItemRecord) { return w?.parentId ?? workSwarmNodeOf(w)?.rootWorkId; }

  /**
   * Build the items for these work items and asks. An ask that names a work
   * item builds that item instead. Each item is complete: all its asks, all
   * their flights, and the records its edges point at.
   */
  materialize(workIds: string[], askIds: string[] = []): CoordinationMapNode[] {
    const want = new Set(workIds);
    this.loadAsks(askIds);
    const asks = [...new Set(askIds)].flatMap(id => this.asks.get(id) ?? []);
    this.loadWork([...want, ...asks.flatMap(a => invocationWorkId(a) ?? [])]);
    const unlinked: InvocationRequest[] = [];
    for (const ask of asks) {
      const id = invocationWorkId(ask);
      if (id && this.work[id]) want.add(id);
      else {
        if (id) this.doubt(ask.id);
        unlinked.push(ask);
      }
    }
    const done = [...want].flatMap(id => this.built.get("w" + id) ?? [])
      .concat(unlinked.flatMap(a => this.built.get("a" + a.id) ?? []));
    const records = [...want].flatMap(id => this.built.has("w" + id) ? [] : this.work[id] ?? []);
    unlinked.splice(0, unlinked.length, ...unlinked.filter(a => !this.built.has("a" + a.id)));
    const nodes = records.flatMap(w => workSwarmNodeOf(w) ?? []);
    this.loadWork([...records.flatMap(w => this.rootOf(w) ?? []), ...nodes.flatMap(n => [...n.needs, ...n.feedsBackTo])]);
    this.loadLoops([...new Set(nodes.map(n => n.rootWorkId))]);
    this.loadLinked(records.map(w => w.id));
    this.loadRuns([...records.flatMap(w => this.linked.get(w.id)?.map(a => a.id) ?? []), ...unlinked.map(a => a.id)]);
    const inputs: [WorkItemRecord | undefined, InvocationRequest | undefined, Run | undefined][] = [];
    for (const w of records) {
      const group = this.linked.get(w.id) ?? [];
      const newest = newestWorkFlight(w.id, group, group.flatMap(a => this.runsOf(a.id))) as Run | undefined;
      inputs.push([w, newest ? this.asks.get(newest.invocationId) : group[0], newest]);
    }
    for (const ask of unlinked) {
      const runs = this.runsOf(ask.id);
      inputs.push([undefined, ask, runs.length ? runs.reduce((a, b) => (a.generation ?? 0) > (b.generation ?? 0) ? a : b) : undefined]);
    }
    this.loadShows(inputs.map(([w, a]) => ({ ...w?.metadata, ...a?.metadata })));
    this.loadChats(inputs.map(([w, a]) => w?.conversationId ?? a?.conversationId));
    return done.concat(inputs.map(([w, ask, run]) => {
      const node = this.item(w, ask, run);
      this.built.set(w ? "w" + w.id : "a" + ask!.id, node);
      return node;
    }));
  }

  private item(w: WorkItemRecord | undefined, ask: InvocationRequest | undefined, run: Run | undefined): CoordinationMapNode {
    const { work, operator, local, now } = this;
    const node = workSwarmNodeOf(w);
    const back = node && this.loops.get(node.rootWorkId);
    const { unmetNeeds, loopTargets } = w ? computeUnmetWorkNeeds(w, work, back) : { unmetNeeds: [], loopTargets: [] };
    const meta = { ...w?.metadata, ...ask?.metadata };
    const ready = taskReadyOf(run);
    const pending = ready?.state === "ready" && run && flightFinishedForReady(run) && ready.nodeId === local;
    const held = pending && ready.heldAt != null;
    const owner = pending ? operator : w?.nextMoveOwnerId ?? text(run?.metadata?.nextMoveOwnerId ?? run?.nextMoveOwner) ?? null;
    const acceptance = w?.acceptanceState === "pending" && (w.state === "review" || w.state === "done");
    const terminal = w ? w.state === "done" || w.state === "cancelled"
      : run && ["completed","failed","cancelled"].includes(run.state);
    const uncertain = ask && this.hopsOf(ask.id).some(h => h.submission === "unknown");
    const group = !held && owner === operator && (!terminal || acceptance || pending) ? "yours"
      : held || unmetNeeds.length || w?.waitingOn || w?.state === "waiting" || run?.state === "waiting" || uncertain
        || (!terminal && run?.state === "failed") ? "blocked" : terminal && !acceptance ? "done" : "working";
    const ref = this.ref(w ? "work" : "invocation", w?.id ?? ask!.id);
    if (!owner && !terminal) this.doubt(ref);
    const conversation = w?.conversationId ?? ask?.conversationId;
    const parent = w && this.rootOf(w);
    const waiting = w?.waitingOn;
    const item: CoordinationItem = {
      ...this.base(w ? "work" : "invocation", w?.id ?? ask!.id,
        Math.max(w?.updatedAt ?? 0, ask?.createdAt ?? 0, run?.updatedAt ?? run?.completedAt ?? run?.startedAt ?? 0), local, ask, meta),
      title: text(w?.title) ?? sessionTaskHeadline(ask?.task) ?? "Ask", workId: w?.id, invocationId: ask?.id,
      state: w?.state ?? null, sourceState: run?.state, acceptanceState: w?.acceptanceState ?? null,
      ownerId: w?.ownerId ?? ask?.targetAgentId ?? null, nextMoveOwnerId: owner, group,
      workRevision: w ? workRevisionOf(w) : undefined,
      waitingOn: waiting ? { kind: waiting.kind, label: text(waiting.label) ?? waiting.kind } : undefined,
      parentRef: parent && work[parent] ? this.workRef(parent) : undefined,
      chatRef: conversation && this.chats.has(conversation) ? this.ref("conversation", conversation) : undefined,
      flightRef: run ? this.ref("flight", run.id) : undefined,
      showRefs: this.showRefs(meta), evidenceRefs: [], unmetNeeds: unmetNeeds.filter(id => work[id]).map(id => this.workRef(id)),
      loopTargets: loopTargets.filter(id => work[id]).map(id => this.workRef(id)),
    };
    const claim = workClaimOf(w);
    if (claim && claim.leaseExpiresAt > now && number(claim.leaseGeneration) !== undefined
        && number(claim.claimedAt) !== undefined && number(claim.renewedAt) !== undefined && number(claim.leaseExpiresAt) !== undefined) {
      const { claimantId, leaseGeneration, claimedAt, renewedAt, leaseExpiresAt } = claim;
      item.claim = { claimantId, leaseGeneration, claimedAt, renewedAt, leaseExpiresAt };
      this.expires = Math.min(this.expires, leaseExpiresAt);
    }
    const edges: CoordinationMapNode["edges"] = [];
    if (item.parentRef) edges.push({ source: item.ref, target: item.parentRef, kind: "parent", loop: false, boundary: false });
    for (const kind of ["needs","feedsBackTo"] as const) for (const id of new Set(node?.[kind])) {
      if (!work[id]) { this.doubt(ref); continue; }
      edges.push({ source: item.ref, kind, target: this.workRef(id), boundary: false,
        loop: kind === "feedsBackTo" || !!back?.has(id + "->" + w!.id) });
    }
    this.index(item, meta, conversation, item.parentRef);
    const scope = this.scopes.get(item.ref)!;
    if (pending && !held) {
      const subject = this.base("flight", run.id, ready.at, local, ask, meta);
      this.decision(subject, "ready", item.title, text(ready.summary) ?? "Review result", ["done","continue","hold"], meta, scope);
    } else if (!ask && acceptance && owner === operator && w.requestedById === operator
        && !meta.lastInvocationId && !meta.lastFlightId && !meta.deliveryRequestId) {
      this.decision(item, "acceptance", item.title, "Review result", ["accept","reopen"], meta, scope);
    }
    return { item, edges };
  }

  decision(subject: CoordinationBase, kind: CoordinationDecision["kind"], title: string,
    consequence: string, permitted: string[], meta: Row, scope: Scope, expiresAt: number | null = null, card?: OperatorCardView) {
    if (expiresAt !== null) {
      if (expiresAt <= this.now) return;
      this.expires = Math.min(this.expires, expiresAt);
    }
    // Do not spread a work item into a decision: claims and graph links are not Inbox fields.
    const { source, authorityNodeId, reach, authority, executionMode, workload, updatedAt, stale } = subject;
    const row: CoordinationDecision = { source, authorityNodeId, reach, authority, executionMode, workload,
      version: "", updatedAt, stale, actions: [], ref: this.ref("decision", subject.ref, this.local, source), kind, title, consequence,
      permitted, card, subjectRef: subject.ref, nextMoveOwnerId: this.operator, expiresAt, showRefs: this.showRefs(meta),
      clusterKey: text(meta.clusterKey), policyKey: text(meta.policyKey) };
    this.scopes.set(row.ref, scope);
    this.decisions.push(row);
  }

  /** The decisions these open questions ask for. A question that needs no answer from the operator makes none. */
  questions(questions: QuestionRecord[]) {
    const { src, local } = this;
    const messageIds = questions.flatMap(q => text(q.metadata?.operatorNeedMessageId) ?? []);
    const messages = src.messages(messageIds);
    const byMessage = new Map(src.invocationsByMessage(messageIds).filter(a => a.messageId).map(a => [a.messageId!, a]));
    this.addAsks([...byMessage.values()]);
    this.loadRuns([...byMessage.values()].map(a => a.id));
    return questions.map(q => {
      const messageId = text(q.metadata?.operatorNeedMessageId);
      const ask = messageId ? byMessage.get(messageId) : undefined;
      const made = this.decisions.length;
      this.question(q, messageId, messageId ? messages.get(messageId) : undefined, ask, local);
      return { question: q, messageId, ask, decision: this.decisions.length > made ? this.decisions.at(-1) : undefined };
    });
  }
  private question(q: QuestionRecord, messageId: string | undefined, msg: Row | undefined, ask: InvocationRequest | undefined, local: string) {
    const meta = q.metadata ?? {};
    if (q.answer || meta.decisionAnswer || (Array.isArray(meta.decisionRequests) && meta.decisionRequests.length)) return;
    const signal = object(object(msg?.metadata).operatorSignal ?? meta.operatorSignal);
    if ((messageId || signal.kind) && (signal.kind !== "need" || signal.blocking !== true)) return;
    if (ask && this.runsOf(ask.id).some(f => f.metadata?.operatorOutcome === "proceeded_with_default")) return;
    const p = object(meta.permissionRequest);
    if ((p.nodeId && p.nodeId !== local) || object(meta.permissionActuation).status === "attempt") return;
    const card = object(meta.operatorCard);
    const permission = Boolean(text(p.version));
    const choices = permission ? strings(p.decisions).filter(v => ["once","project","user","deny"].includes(v))
      : card.kind === "decision" ? ["pick","something_else","show_more"]
      : card.kind === "permission" && Array.isArray(card.answers)
        ? card.answers.map(a => object(a).kind).filter((v): v is string => v === "allow_once" || v === "allow_always" || v === "deny") : [];
    const kind = !choices.length ? "thread" : permission ? "permission" : "card";
    const subject = this.base("question", q.id, q.updatedAt, local, ask, meta);
    const deadline = number(p.expiresAt ?? meta.expiresAt ?? ask?.metadata?.operatorAnswerDeadline);
    const options = Array.isArray(card.options)
      ? card.options.slice(0, 16).flatMap(o => text(object(o).label) ?? []) : choices;
    const context = { ...ask?.metadata, ...meta };
    this.index(subject, context, q.conversationId);
    this.decision(subject, kind, text(q.title) ?? "Question", text(q.summary) ?? "Open thread",
      choices.length ? choices : ["open"], context, this.scopes.get(subject.ref)!, deadline ?? null,
      kind === "thread" ? undefined : { id: q.id, createdAt: q.createdAt, state: "open",
        plain: { question: text(card.question ?? q.summary ?? q.title) ?? "Question", options, answerDeadline: deadline } });
  }

  /** A shared work item mirrored from a peer. */
  mirrorItem(m: PeerMirrorRow): CoordinationMapNode | undefined {
    if (!this.peers.has(m.originNodeId) || !m.record) return;
    const stale = this.stale(m.originNodeId);
    const state = text(m.record.status);
    const item: CoordinationItem = { ...this.base("work", m.id, number(m.record.updatedAt) ?? m.createdAt, m.originNodeId),
      stale, title: text(m.record.title) ?? "Shared work", workId: m.id, state: null, sourceState: state,
      group: state === "done" || state === "cancelled" ? "done" : state === "waiting" ? "blocked" : "working",
      ownerId: null, nextMoveOwnerId: null, acceptanceState: null, showRefs: [], evidenceRefs: [], unmetNeeds: [], loopTargets: [] };
    this.index(item, object(m.record.metadata), m.conversationId ?? undefined);
    return { item, edges: [] };
  }

  chat(c: Row, id: string, node: string, readSeq: number | null, stale = false): CoordinationChat {
    const last = text(c.lastMessageId);
    const row: CoordinationChat = { ...this.base("conversation", id, number(c.lastMessageAt) || number(c.createdAt) || 0, node),
      title: text(c.title) ?? "Conversation", conversationId: id, stale, readSeq,
      unread: readSeq === null ? null : Math.max(0, (number(c.lastSeq) ?? 0) - readSeq),
      lastMessageRef: last ? this.ref("message", last, node) : null };
    this.index(row, object(c.metadata), id);
    return row;
  }

  flight(run: Run): CoordinationFlight | undefined {
    const ask = this.asks.get(run.invocationId);
    if (!ask || !VALID_RUN.has(run.state)) {
      this.partial = true;
      return;
    }
    const w = this.work[invocationWorkId(ask) ?? ""];
    if (invocationWorkId(ask) && !w) this.partial = true;
    const row: CoordinationFlight = {
      ...this.base("flight", run.id, run.updatedAt ?? run.completedAt ?? run.startedAt ?? ask.createdAt, this.local, ask, w?.metadata),
      flightId: run.id, invocationId: ask.id, generation: number(run.generation) ?? 1, state: run.state,
      nextMoveOwnerId: text(run.metadata?.nextMoveOwnerId ?? run.nextMoveOwner) ?? w?.nextMoveOwnerId ?? null,
      workRef: w ? this.workRef(w.id) : undefined, sessionRef: run.sessionId ? this.ref("session", run.sessionId) : undefined,
      hops: this.hopsOf(ask.id),
    };
    this.index(row, { ...w?.metadata, ...ask.metadata }, ask.conversationId ?? w?.conversationId,
      w ? this.workRef(this.rootOf(w) ?? w.id) : undefined);
    return row;
  }

  /** The asks and work items behind these flights. */
  owners(runs: Run[]) {
    this.loadAsks(runs.map(r => r.invocationId));
    const work: string[] = [], asks: string[] = [];
    for (const run of runs) {
      const ask = this.asks.get(run.invocationId);
      if (!ask) { this.partial = true; continue; }
      const id = invocationWorkId(ask);
      if (id) work.push(id);
      asks.push(ask.id);
    }
    return { work, asks };
  }
}

/** A source read newest first, one chunk at a time. */
type Feed = { at: number; more: boolean; pull(chunk: number): void };

/**
 * A newest-first list merged from several feeds. Every unread row is older
 * than the newest frontier still open, so the prefix at or above it is final.
 * Pages read that prefix; a deeper page reads more chunks first. Final rows
 * never change, so a page that was served once is served the same way again.
 */
export class Lazy {
  readonly feeds: Feed[] = [];
  private readonly known = new Set<string>();
  private fresh: Item[] = [];
  sorted: Item[] = [];
  safe = 0;
  bytes = 0;
  /** Loaded items by the parent they name. */
  private readonly children = new Map<string, Branch[]>();

  /** A surface of work items passes the live set: a rollup counts open descendants no page has read. */
  constructor(private readonly chunk: number, readonly model: Model, private readonly filters: Filters,
    private readonly live?: LiveSet) {}

  get size() { return this.known.size; }
  add(rows: Item[]) {
    for (const row of rows) {
      const base = rowBase(row);
      if (this.known.has(base.ref) || !matches(this.model.scopes.get(base.ref), this.filters, base)) continue;
      this.known.add(base.ref);
      this.fresh.push(row);
      if (this.live && "item" in row && row.item.parentRef) append(this.children, row.item.parentRef, branch(row.item));
      this.bytes += 512 + JSON.stringify(row).length;
    }
  }
  get exhausted() { return this.feeds.every(f => !f.more); }
  private settle() {
    const open = this.feeds.filter(f => f.more);
    const floor = open.length ? Math.max(...open.map(f => f.at)) : -Infinity;
    if (this.fresh.length) {
      this.sorted = [...this.sorted.slice(0, this.safe), ...[...this.sorted.slice(this.safe), ...this.fresh].sort(ordered)];
      this.fresh = [];
    }
    let safe = this.safe;
    while (safe < this.sorted.length && rowBase(this.sorted[safe]!).updatedAt >= floor) safe++;
    if (this.live && safe > this.safe) this.rollup(this.live, safe);
    this.safe = safe;
  }
  /** Rollups of the rows about to become final, over their loaded and live descendants only. */
  private rollup(live: LiveSet, safe: number) {
    const rows = (this.sorted as CoordinationMapNode[]).slice(this.safe, safe);
    const tree = new Map<string, Branch>();
    const queue = rows.map(row => branch(row.item));
    for (const node of queue) {
      if (tree.has(node.ref)) continue;
      tree.set(node.ref, node);
      queue.push(...this.children.get(node.ref) ?? [], ...live.children(node.ref, this.filters));
    }
    const { totals, complete } = rollups([...tree.values()]);
    if (!complete) this.model.partial = true;
    for (const node of rows) {
      const total = totals.get(node.item.ref);
      if (total) node.rollup = node.item.rollup = total;
    }
  }
  /** Make at least `count` rows final, or read every feed to its end. */
  ensure(count: number) {
    this.settle();
    while (this.safe < count && !this.exhausted) {
      const feed = this.feeds.filter(f => f.more).reduce((a, b) => b.at > a.at ? b : a);
      feed.pull(this.chunk);
      this.settle();
    }
    return this;
  }
}

function feed<T>(read: (before: number, limit: number) => Chunk<T>, take: (rows: T[]) => void): Feed {
  const state: Feed = { at: TOP, more: true, pull(limit) {
    const chunk = read(state.at, limit);
    state.at = chunk.at;
    state.more = chunk.more;
    take(chunk.rows);
  } };
  return state;
}

export type Surface = { lazy: Lazy; model: Model; counts?: WorkCounts; total?: number };

/** Work counts: exact over the live set; finished history is counted, not read. */
function counts(model: Model, live: LiveSet, filters: Filters) {
  const { groups: counts, listed } = live.counts(filters);
  if (Object.keys(filters).length) return counts;
  // Every work item and every ask without one is an item. Those not live are finished.
  counts.done += Math.max(0, model.src.workCount() + model.src.unlinkedCount() - listed);
  for (const { group, n } of model.src.mirror.coordinationWorkCounts(model.peers)) counts[group] += n;
  return counts;
}

/**
 * Work, asks and flights newest first. A page reads only its own rows: the
 * live set answers the counts and rollups, so open work is never loaded whole.
 */
export function workSurface(input: Inputs, now: number, filters: Filters, chunk: number, live: LiveSet): Surface {
  const model = new Model(input, now);
  const { lens = "list", ...rows } = filters;
  model.partial = live.partial;
  const totals = counts(model, live, rows);
  const lazy = new Lazy(chunk, model, rows, lens === "flights" ? undefined : live);
  if (lens === "flights") {
    lazy.feeds.push(feed(model.src.recentFlights.bind(model.src), runs => {
      const owners = model.owners(runs);
      model.loadWork(owners.work);
      model.loadRuns(owners.asks);
      lazy.add(runs.flatMap(run => model.flight(run) ?? []));
    }));
    return { lazy, model, counts: totals };
  }
  // An item's time is the newest of its record, its ask and its flight, so one of these reaches it in order.
  lazy.feeds.push(
    feed(model.src.recentWork.bind(model.src), work => { model.addWork(work); lazy.add(model.materialize(work.map(w => w.id))); }),
    feed(model.src.recentFlights.bind(model.src), runs => { const o = model.owners(runs); lazy.add(model.materialize(o.work, o.asks)); }),
    feed(model.src.recentInvocations.bind(model.src), asks => {
      model.addAsks(asks);
      lazy.add(model.materialize([], asks.map(a => a.id)));
    }),
  );
  if (rows.reach !== "this_host" && rows.authority !== "owner") {
    lazy.feeds.push(feed((before, limit) => model.src.mirrorRecent("work", before, limit),
      mirrored => lazy.add(mirrored.flatMap(m => model.mirrorItem(m) ?? []))));
  }
  return { lazy, model, counts: totals };
}

export function chatSurface(input: Inputs, now: number, filters: Filters, chunk: number): Surface {
  const model = new Model(input, now);
  const lazy = new Lazy(chunk, model, filters);
  const local = (rows: Row[]) => {
    const seqs = model.src.readSeqs(model.operator, rows.map(r => String(r.id)));
    lazy.add(rows.filter(r => typeof r.id === "string")
      .map(r => model.chat(r, String(r.id), model.local, seqs.get(String(r.id)) ?? null)));
  };
  const mirrored = (rows: PeerMirrorRow[]) => lazy.add(rows.flatMap(m => !model.peers.has(m.originNodeId) || !m.record ? []
    : [model.chat(m.record, m.id, m.originNodeId, null, model.stale(m.originNodeId))]));
  if (filters.conversationId) {
    // A single chat: read it by key on each side instead of walking history.
    local(model.src.conversationsById([filters.conversationId]));
    mirrored(input.mirror.coordinationById("conversation", filters.conversationId));
    return { lazy, model };
  }
  if (filters.reach !== "my_hosts" && filters.reach !== "outside" && filters.authority !== "observe") {
    lazy.feeds.push(feed(model.src.conversations.bind(model.src), local));
  }
  if (filters.reach !== "this_host" && filters.reach !== "outside" && filters.authority !== "owner") {
    lazy.feeds.push(feed((before, limit) => model.src.mirrorRecent("conversation", before, limit), mirrored));
  }
  return { lazy, model };
}

/** Every open decision. The live set holds those of questions and items; A2A approvals are held by their own store. */
export function inboxSurface(input: Inputs, now: number, filters: Filters, live: LiveSet): Surface {
  const model = new Model(input, now);
  const { local } = model;
  model.partial = live.partialInbox;
  for (const { row, scope } of live.decisions()) {
    if (row.expiresAt !== null) {
      if (row.expiresAt <= now) continue;
      model.expires = Math.min(model.expires, row.expiresAt);
    }
    model.scopes.set(row.ref, scope);
    model.decisions.push(row);
  }
  for (const a of input.approvals()) {
    const subject = model.base("effect", a.approvalId, Date.parse(a.createdAt), local, undefined, { workloadId: a.workloadId });
    subject.source = "a2a";
    subject.ref = model.ref("effect", a.approvalId, local, "a2a");
    subject.reach = "outside";
    model.decision(subject, "effect", "Approve external task", text(a.text) ?? "External request",
      ["approve", "deny"], {}, { reach: "outside" }, Date.parse(a.expiresAt));
  }
  const lazy = new Lazy(0, model, filters);
  lazy.add(model.decisions);
  return { lazy, model, total: lazy.size };
}

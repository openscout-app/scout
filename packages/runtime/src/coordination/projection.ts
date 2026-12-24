import { createHash } from "node:crypto";
import {
  computeSwarmBackEdges, computeUnmetWorkNeeds, flightFinishedForReady, inferExecutionMode,
  isValidWorkloadId, sessionTaskHeadline, taskReadyOf, taskSubjectOf, workClaimOf, workRevisionOf, workSwarmNodeOf, workSwarmRootOf,
  type A2APendingApprovalRecord, type CollaborationRecord, type CoordinationBase, type CoordinationChat,
  type CoordinationDecision, type CoordinationFlight, type CoordinationItem, type CoordinationMapNode,
  type CoordinationScope, type CoordinationWorkload, type DeliveryIntent, type FlightRecord,
  type InvocationRequest, type OperatorCardView, type WorkItemRecord, type WorkRollup,
} from "@openscout/protocol";
import { invocationWorkId, newestWorkFlight } from "../broker-failed-work.js";
import type { SQLiteControlPlaneStore } from "../sqlite-store.js";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineReaderPool } from "../spine/reader.js";
import type { SpinePeerMirror } from "../spine/peer-mirror.js";
import type { SpineCollection } from "../spine/types.js";

export type Inputs = {
  reader: SpineReaderPool;
  mirror: SpinePeerMirror;
  db: ControlPlaneSqliteDatabase;
  store: Pick<SQLiteControlPlaneStore, "listCollaborationRecords">;
  peers: () => Set<string>;
  approvals: () => A2APendingApprovalRecord[];
  operator: string;
};
type Scope = CoordinationScope & { projectId?: string; chatRef?: string; rootRef?: string };
export type Projection = {
  chats: CoordinationChat[]; inbox: CoordinationDecision[]; nodes: CoordinationMapNode[]; flights: CoordinationFlight[];
  scopes: Map<string, Scope>; partial: boolean; expires: number;
};
type Row = Record<string, unknown>;
type Run = FlightRecord & { generation?: number; nextMoveOwner?: string; updatedAt?: number };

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
function* records<T>(reader: SpineReaderPool, collection: SpineCollection, filter: Row = {}) {
  let before: string | null = null;
  do {
    const page = reader.listInternal(collection, filter, { before, limit: 500, stableParentOrder: true });
    for (const row of page.items) yield row as T;
    before = page.nextCursor;
  } while (before);
}
function* collaboration(store: Inputs["store"]) {
  let last: CollaborationRecord | undefined;
  for (;;) {
    const page: CollaborationRecord[] = store.listCollaborationRecords({ orderByCreatedAt: true, limit: 500,
      afterId: last?.id, afterCreatedAt: last?.createdAt });
    yield* page;
    if (page.length < 500) return;
    last = page.at(-1);
  }
}
function append<T>(groups: Map<string, T[]>, id: string, item: T) {
  if (!groups.has(id)) groups.set(id, []);
  groups.get(id)!.push(item);
}

/** Count each descendant once, bottom-up. Cyclic legacy parents cannot recurse forever. */
function rollups(nodes: CoordinationMapNode[]) {
  const byRef = new Map(nodes.map(n => [n.item.ref, n]));
  const pending = new Map<string, number>();
  for (const { item } of nodes) if (item.parentRef) pending.set(item.parentRef, (pending.get(item.parentRef) ?? 0) + 1);
  const queue = nodes.filter(n => !pending.has(n.item.ref));
  for (const { item } of queue) {
    const parent = item.parentRef && byRef.get(item.parentRef);
    if (!parent) continue;
    const total: WorkRollup = parent.rollup ?? { childCount: 0, activeCount: 0, blockedCount: 0, failedCount: 0 };
    total.childCount += 1 + (item.rollup?.childCount ?? 0);
    total.activeCount += Number(item.group === "working" || item.group === "yours") + (item.rollup?.activeCount ?? 0);
    total.blockedCount += Number(item.group === "blocked") + (item.rollup?.blockedCount ?? 0);
    total.failedCount += Number(item.sourceState === "failed" || item.waitingOn?.kind === "failed_run") + (item.rollup?.failedCount ?? 0);
    parent.rollup = parent.item.rollup = total;
    const left = pending.get(parent.item.ref)! - 1;
    pending.set(parent.item.ref, left);
    if (!left) queue.push(parent);
  }
  return queue.length === nodes.length;
}

/** Read every durable page, never the daemon's bounded working snapshot. Only allowlisted fields leave here. */
export function project(input: Inputs, now: number): Projection {
  const { reader, mirror, db, operator } = input;
  const local = reader.head().nodeId;
  const peers = input.peers();
  const view: Projection = { chats: [], nodes: [], flights: [], inbox: [], scopes: new Map(), partial: false, expires: Infinity };
  const ref = (kind: string, id: string, node = local, source = "scout") =>
    Buffer.from(JSON.stringify([source, node, kind, id])).toString("base64url");
  const workRef = (id: string) => ref("work", id);
  function base(kind: string, id: string, updatedAt: number, node = local, ask?: InvocationRequest, meta: Row = {}): CoordinationBase {
    const outside = Boolean(ask?.metadata?.a2aEdgeTaskId || ask?.metadata?.a2aCallerPrincipalId);
    const target = ask?.targetNodeId ?? node;
    const budget = workload({ ...meta, ...ask?.metadata });
    return { ref: ref(kind, id, node), source: "scout", authorityNodeId: node,
      reach: outside ? "outside" : target === local ? "this_host" : peers.has(target) ? "my_hosts" : "outside",
      authority: node === local ? "owner" : "observe", executionMode: budget ? "workload" : ask
        ? inferExecutionMode({ explicit: ask.execution?.executionMode, workload: ask.execution?.workload }) : null,
      workload: budget, version: String(updatedAt), updatedAt, actions: [], stale: false };
  }
  function index(row: CoordinationBase, meta: Row, conversationId?: string, rootRef?: string) {
    view.scopes.set(row.ref, { conversationId, reach: row.reach, rootRef, projectId: text(meta.projectId),
      compartmentId: row.workload?.compartmentId ?? text(meta.compartmentId), missionId: text(meta.missionId),
      chatRef: conversationId ? ref("conversation", conversationId, row.authorityNodeId ?? local) : undefined });
    row.version = digest(row);
  }

  function showRefs(meta: Row) {
    const show = taskSubjectOf(meta.subject);
    return show && reader.get("show", show.showId).record ? [ref("show", show.showId)] : [];
  }

  const read = new Map<string, number>();
  for (const m of records<Row>(reader, "member", { actorId: operator })) {
    if (typeof m.conversationId === "string") read.set(m.conversationId, number(m.readSeq) ?? 0);
  }
  const chatRefs = new Map<string, string>();
  function chat(c: Row, id: string, node: string, stale = false) {
    const readSeq = node === local ? read.get(id) ?? null : null;
    const last = text(c.lastMessageId);
    const row: CoordinationChat = { ...base("conversation", id, number(c.lastMessageAt) || number(c.createdAt) || 0, node),
      title: text(c.title) ?? "Conversation", conversationId: id, stale, readSeq,
      unread: readSeq === null ? null : Math.max(0, (number(c.lastSeq) ?? 0) - readSeq),
      lastMessageRef: last ? ref("message", last, node) : null };
    if (node === local) chatRefs.set(id, row.ref);
    index(row, object(c.metadata), id);
    view.chats.push(row);
  }
  for (const c of records<Row>(reader, "conversation")) {
    if (typeof c.id === "string") chat(c, c.id, local);
  }
  const synced = new Map<string, boolean>();
  for (const m of mirror.coordinationRows()) {
    const node = m.originNodeId;
    if (!peers.has(node) || !m.record) continue;
    if (!synced.has(node)) synced.set(node, mirror.readCursor(node)?.synced === true);
    const stale = !synced.get(node);
    if (stale) view.partial = true;
    if (m.coll === "conversation") chat(m.record, m.id, node, stale);
    else {
      const state = text(m.record.status);
      const item: CoordinationItem = { ...base("work", m.id, number(m.record.updatedAt) ?? m.createdAt, node),
        stale, title: text(m.record.title) ?? "Shared work", workId: m.id, state: null, sourceState: state,
        group: state === "done" || state === "cancelled" ? "done" : state === "waiting" ? "blocked" : "working",
        ownerId: null, nextMoveOwnerId: null, acceptanceState: null, showRefs: [], evidenceRefs: [], unmetNeeds: [], loopTargets: [] };
      index(item, object(m.record.metadata), m.conversationId ?? undefined);
      view.nodes.push({ item, edges: [] });
    }
  }

  const work: Record<string, WorkItemRecord> = Object.create(null);
  const questions = [];
  for (const record of collaboration(input.store)) {
    if (record.kind === "work_item") work[record.id] = record;
    else if (record.state === "open" && record.nextMoveOwnerId === operator) questions.push(record);
  }
  const asks = new Map<string, InvocationRequest>();
  const linked = new Map<string, InvocationRequest[]>();
  for (const ask of records<InvocationRequest>(reader, "invocation")) {
    // The kernel accepts targetActorId without the legacy targetAgentId alias.
    ask.targetAgentId ??= text((ask as InvocationRequest & { targetActorId?: string }).targetActorId) ?? "";
    asks.set(ask.id, ask);
    const id = invocationWorkId(ask);
    if (id && work[id]) append(linked, id, ask);
    else if (id) view.partial = true;
  }
  const attempts = new Map(db.query<{ delivery_id: string; n: number }>(
    "SELECT delivery_id, COUNT(*) AS n FROM delivery_attempts GROUP BY delivery_id").all().map(r => [r.delivery_id, r.n]));
  const hops = new Map<string, CoordinationFlight["hops"]>();
  for (const d of records<DeliveryIntent & { nextAttemptAt?: number }>(reader, "delivery")) {
    if (!d.invocationId) continue;
    const submission = object(d.metadata?.peerSubmission).status;
    append(hops, d.invocationId, { deliveryId: d.id, nodeId: d.targetNodeId, status: d.status, attempts: attempts.get(d.id) ?? 0,
      submission: submission === "unknown" || submission === "peer_acked" ? submission : undefined,
      nextAttemptAt: number(d.nextAttemptAt ?? d.metadata?.nextAttemptAt) });
  }
  const runs = new Map<string, Run[]>();
  const scopeMeta = (w?: WorkItemRecord, a?: InvocationRequest) => ({ ...w?.metadata, ...a?.metadata });
  const rootOf = (w?: WorkItemRecord) => w?.parentId ?? workSwarmNodeOf(w)?.rootWorkId;
  for (const run of records<Run>(reader, "flight")) {
    const ask = asks.get(run.invocationId);
    if (!ask || !["queued","waking","running","waiting","completed","failed","cancelled"].includes(run.state)) {
      view.partial = true;
      continue;
    }
    append(runs, ask.id, run);
    const w = work[invocationWorkId(ask) ?? ""];
    const row: CoordinationFlight = {
      ...base("flight", run.id, run.updatedAt ?? run.completedAt ?? run.startedAt ?? ask.createdAt, local, ask, w?.metadata),
      flightId: run.id, invocationId: ask.id, generation: number(run.generation) ?? 1, state: run.state,
      nextMoveOwnerId: text(run.metadata?.nextMoveOwnerId ?? run.nextMoveOwner) ?? w?.nextMoveOwnerId ?? null,
      workRef: w ? workRef(w.id) : undefined, sessionRef: run.sessionId ? ref("session", run.sessionId) : undefined,
      hops: hops.get(ask.id) ?? [],
    };
    index(row, scopeMeta(w, ask), ask.conversationId ?? w?.conversationId, w ? workRef(rootOf(w) ?? w.id) : undefined);
    view.flights.push(row);
  }

  const byMessage = new Map([...asks.values()].filter(a => a.messageId).map(a => [a.messageId, a]));
  function decision(subject: CoordinationBase, kind: CoordinationDecision["kind"], title: string,
    consequence: string, permitted: string[], meta: Row, scope: Scope, expiresAt: number | null = null, card?: OperatorCardView) {
    if (expiresAt !== null) {
      if (expiresAt <= now) return;
      view.expires = Math.min(view.expires, expiresAt);
    }
    // Do not spread a work item into a decision: claims and graph links are not Inbox fields.
    const { source, authorityNodeId, reach, authority, executionMode, workload, version, updatedAt, stale } = subject;
    const row: CoordinationDecision = { source, authorityNodeId, reach, authority, executionMode, workload,
      version, updatedAt, stale, actions: [], ref: ref("decision", subject.ref, local, source), kind, title, consequence, permitted, card,
      subjectRef: subject.ref, nextMoveOwnerId: operator, expiresAt, showRefs: showRefs(meta),
      clusterKey: text(meta.clusterKey), policyKey: text(meta.policyKey) };
    row.version = digest(row);
    view.scopes.set(row.ref, scope);
    view.inbox.push(row);
  }
  for (const q of questions) {
    const meta = q.metadata ?? {};
    if (q.answer || meta.decisionAnswer || (Array.isArray(meta.decisionRequests) && meta.decisionRequests.length)) continue;
    const messageId = text(meta.operatorNeedMessageId);
    const msg = messageId ? reader.get("message", messageId).record : null;
    const signal = object(object(msg?.metadata).operatorSignal ?? meta.operatorSignal);
    if ((messageId || signal.kind) && (signal.kind !== "need" || signal.blocking !== true)) continue;
    const ask = byMessage.get(messageId);
    if (ask && runs.get(ask.id)?.some(f => f.metadata?.operatorOutcome === "proceeded_with_default")) continue;
    const p = object(meta.permissionRequest);
    if ((p.nodeId && p.nodeId !== local) || object(meta.permissionActuation).status === "attempt") continue;
    const card = object(meta.operatorCard);
    const permission = Boolean(text(p.version));
    const choices = permission ? strings(p.decisions).filter(v => ["once","project","user","deny"].includes(v))
      : card.kind === "decision" ? ["pick","something_else","show_more"]
      : card.kind === "permission" && Array.isArray(card.answers)
        ? card.answers.map(a => object(a).kind).filter((v): v is string => v === "allow_once" || v === "allow_always" || v === "deny") : [];
    const kind = !choices.length ? "thread" : permission ? "permission" : "card";
    const subject = base("question", q.id, q.updatedAt, local, ask, meta);
    const deadline = number(p.expiresAt ?? meta.expiresAt ?? ask?.metadata?.operatorAnswerDeadline);
    const options = Array.isArray(card.options)
      ? card.options.slice(0, 16).flatMap(o => text(object(o).label) ?? []) : choices;
    const context = { ...ask?.metadata, ...meta };
    subject.version = digest([p.version, card, q.updatedAt]);
    index(subject, context, q.conversationId);
    decision(subject, kind, text(q.title) ?? "Question", text(q.summary) ?? "Open thread",
      choices.length ? choices : ["open"], context, view.scopes.get(subject.ref)!, deadline ?? null,
      kind === "thread" ? undefined : { id: q.id, createdAt: q.createdAt, state: "open",
        plain: { question: text(card.question ?? q.summary ?? q.title) ?? "Question", options, answerDeadline: deadline } });
  }
  for (const a of input.approvals()) {
    const subject = base("effect", a.approvalId, Date.parse(a.createdAt), local, undefined, { workloadId: a.workloadId });
    subject.source = "a2a";
    subject.ref = ref("effect", a.approvalId, local, "a2a");
    subject.reach = "outside";
    decision(subject, "effect", "Approve external task", text(a.text) ?? "External request",
      ["approve", "deny"], {}, { reach: "outside" }, Date.parse(a.expiresAt));
  }

  // Compute loops once per complete sibling set, before any page or lens filtering.
  const siblings = new Map<string, string[]>();
  for (const w of Object.values(work)) {
    const node = workSwarmNodeOf(w);
    if (node) append(siblings, node.rootWorkId, w.id);
  }
  const loops = new Map<string, Set<string>>();
  for (const [root, ids] of siblings) {
    const ordered = new Set([...(workSwarmRootOf(work[root])?.taskWorkIds ?? []), ...ids.sort()]);
    const graph = new Map<string, { needs: string[] }>();
    for (const id of ordered) {
      const node = workSwarmNodeOf(work[id]);
      if (node?.rootWorkId === root) graph.set(id, node);
    }
    loops.set(root, computeSwarmBackEdges(graph));
  }
  function addItem(w: WorkItemRecord | undefined, ask: InvocationRequest | undefined, run: Run | undefined) {
    const node = workSwarmNodeOf(w);
    const back = node && loops.get(node.rootWorkId);
    const { unmetNeeds, loopTargets } = w ? computeUnmetWorkNeeds(w, work, back) : { unmetNeeds: [], loopTargets: [] };
    const meta = scopeMeta(w, ask);
    const ready = taskReadyOf(run);
    const pending = ready?.state === "ready" && run && flightFinishedForReady(run) && ready.nodeId === local;
    const held = pending && ready.heldAt != null;
    const owner = pending ? operator : w?.nextMoveOwnerId ?? text(run?.metadata?.nextMoveOwnerId ?? run?.nextMoveOwner) ?? null;
    const acceptance = w?.acceptanceState === "pending" && (w.state === "review" || w.state === "done");
    const terminal = w ? w.state === "done" || w.state === "cancelled"
      : run && ["completed","failed","cancelled"].includes(run.state);
    const uncertain = ask && hops.get(ask.id)?.some(h => h.submission === "unknown");
    const group = !held && owner === operator && (!terminal || acceptance || pending) ? "yours"
      : held || unmetNeeds.length || w?.waitingOn || w?.state === "waiting" || run?.state === "waiting" || uncertain
        || (!terminal && run?.state === "failed") ? "blocked" : terminal && !acceptance ? "done" : "working";
    if (!owner && !terminal) view.partial = true;
    const conversation = w?.conversationId ?? ask?.conversationId;
    const parent = w && rootOf(w);
    const waiting = w?.waitingOn;
    const item: CoordinationItem = {
      ...base(w ? "work" : "invocation", w?.id ?? ask!.id,
        Math.max(w?.updatedAt ?? 0, ask?.createdAt ?? 0, run?.updatedAt ?? run?.completedAt ?? run?.startedAt ?? 0), local, ask, meta),
      title: text(w?.title) ?? sessionTaskHeadline(ask?.task) ?? "Ask", workId: w?.id, invocationId: ask?.id,
      state: w?.state ?? null, sourceState: run?.state, acceptanceState: w?.acceptanceState ?? null,
      ownerId: w?.ownerId ?? ask?.targetAgentId ?? null, nextMoveOwnerId: owner, group,
      workRevision: w ? workRevisionOf(w) : undefined,
      waitingOn: waiting ? { kind: waiting.kind, label: text(waiting.label) ?? waiting.kind } : undefined,
      parentRef: parent && work[parent] ? workRef(parent) : undefined,
      chatRef: conversation && chatRefs.get(conversation), flightRef: run ? ref("flight", run.id) : undefined,
      showRefs: showRefs(meta), evidenceRefs: [], unmetNeeds: unmetNeeds.filter(id => work[id]).map(workRef),
      loopTargets: loopTargets.filter(id => work[id]).map(workRef),
    };
    const claim = workClaimOf(w);
    if (claim && claim.leaseExpiresAt > now && number(claim.leaseGeneration) !== undefined
        && number(claim.claimedAt) !== undefined && number(claim.renewedAt) !== undefined && number(claim.leaseExpiresAt) !== undefined) {
      const { claimantId, leaseGeneration, claimedAt, renewedAt, leaseExpiresAt } = claim;
      item.claim = { claimantId, leaseGeneration, claimedAt, renewedAt, leaseExpiresAt };
      view.expires = Math.min(view.expires, leaseExpiresAt);
    }
    const edges: CoordinationMapNode["edges"] = [];
    if (item.parentRef) edges.push({ source: item.ref, target: item.parentRef, kind: "parent", loop: false, boundary: false });
    for (const kind of ["needs","feedsBackTo"] as const) for (const id of new Set(node?.[kind])) {
      if (!work[id]) { view.partial = true; continue; }
      edges.push({ source: item.ref, kind, target: workRef(id), boundary: false,
        loop: kind === "feedsBackTo" || !!back?.has(id + "->" + w!.id) });
    }
    index(item, meta, conversation, item.parentRef);
    view.nodes.push({ item, edges });
    const scope = view.scopes.get(item.ref)!;
    if (pending && !held) {
      const subject = base("flight", run.id, ready.at, local, ask, meta);
      decision(subject, "ready", item.title, text(ready.summary) ?? "Review result", ["done","continue","hold"], meta, scope);
    } else if (!ask && acceptance && owner === operator && w.requestedById === operator
        && !meta.lastInvocationId && !meta.lastFlightId && !meta.deliveryRequestId) {
      decision(item, "acceptance", item.title, "Review result", ["accept","reopen"], meta, scope);
    }
  }
  for (const w of Object.values(work)) {
    const group = linked.get(w.id) ?? [];
    const newest = newestWorkFlight(w.id, group, group.flatMap(a => runs.get(a.id) ?? [])) as Run | undefined;
    addItem(w, newest ? asks.get(newest.invocationId) : group[0], newest);
  }
  for (const ask of asks.values()) {
    if (work[invocationWorkId(ask) ?? ""]) continue;
    const latest = runs.get(ask.id)?.reduce((a, b) => (a.generation ?? 0) > (b.generation ?? 0) ? a : b);
    addItem(undefined, ask, latest);
  }
  if (!rollups(view.nodes)) view.partial = true;
  return view;
}

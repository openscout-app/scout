import {
  taskSubjectOf, workSwarmNodeOf, workSwarmRootOf,
  type CoordinationDecision, type CoordinationHead, type CoordinationMapNode, type QuestionRecord, type WorkCounts, type WorkItemRecord,
} from "@openscout/protocol";
import { invocationWorkId } from "../broker-failed-work.js";
import { workMigrationPhase } from "../sqlite-store.js";
import { branch, digest, matches, Model, type Branch, type Filters, type Inputs, type Scope } from "./projection.js";
import { ACTIVE_FLIGHT_STATES } from "./sources.js";

/** An ask has no flight only until dispatch writes one, so the newest asks cover it. */
const RECENT_ASKS = 64;
/** Past this many changes since the last read, building the set again is cheaper than following them. */
const MAX_CHANGES = 2_000;
/** The log also holds rows no item reads. A read after a long quiet spell must not walk them all to find a few. */
const MAX_LOG = 20_000;
const ACTIVE = new Set<string>(ACTIVE_FLIGHT_STATES);

type Decided = { row: CoordinationDecision; scope: Scope };
/** One live item, reduced to what counts, rollups and the Inbox read of it. */
type Entry = {
  branch: Branch;
  scope: Scope;
  /** `workCount` or `unlinkedCount` counts it too. */
  listed: boolean;
  /** Live by its own state. Otherwise it stays only while one of its asks is among the newest. */
  anchored: boolean;
  partial: boolean;
  /** The Inbox reads it: it awaits acceptance or has a Ready flight. */
  review: boolean;
  decisions: Decided[];
  asks: string[];
  /** The rows it was built from (`i` ask, `f` flight, `d` delivery, `s` show): a change to one builds it again. */
  links: string[];
  /** Work items whose state or existence it was built against. */
  needs: string[];
  swarm?: string;
};
type Question = { decided?: Decided; links: string[] };

function add<K, V>(index: Map<K, Set<V>>, key: K, value: V) {
  const set = index.get(key);
  if (set) set.add(value); else index.set(key, new Set([value]));
}
function remove<K, V>(index: Map<K, Set<V>>, key: K, value: V) {
  const set = index.get(key);
  if (set?.delete(value) && !set.size) index.delete(key);
}

/** What other items read of a work item: whether it is done, and its place in a swarm. */
function face(w: WorkItemRecord | undefined) {
  if (!w) return "";
  const node = workSwarmNodeOf(w);
  return JSON.stringify([w.state === "done", node?.rootWorkId, node?.needs, workSwarmRootOf(w)?.taskWorkIds]);
}

/**
 * Every item that is open, awaits acceptance, has an active or Ready flight or
 * was just asked for, and every open question to the operator.
 *
 * Exact totals over that set need all of it, but a read must not load it. So
 * it is loaded once per process, and each later head applies only the rows the
 * Spine log and the aux journal name since the last one. It is a cache: a gap
 * in either journal, or a new store, peer set or work authority, loads it again.
 */
export class LiveSet {
  private at = "";
  private seq = 0;
  private auxSeq = 0;
  private readonly entries = new Map<string, Entry>();
  private readonly questions = new Map<string, Question>();
  /** Linked row -> the entries (by key) and questions (by id) built from it. */
  private readonly owners = new Map<string, Set<string>>();
  private readonly asked = new Map<string, Set<string>>();
  private readonly dependents = new Map<string, Set<string>>();
  private readonly swarms = new Map<string, Set<string>>();
  /** Members of those swarms, finished ones too: one that leaves can open a loop. */
  private readonly swarmOf = new Map<string, string>();
  private readonly faces = new Map<string, string>();
  private readonly branches = new Map<string, Set<string>>();
  private readonly loose = new Set<string>();
  /** Live flights whose ask is missing: nothing to list, but the view is partial. */
  private readonly adrift = new Map<string, { ask: string; ready: boolean }>();
  private readonly decided = new Map<string, Decided>();
  private groups: WorkCounts = { yours: 0, working: 0, blocked: 0, done: 0 };
  private listed = 0;
  private doubts = 0;
  private reviewDoubts = 0;

  constructor(private readonly input: Inputs) {}

  get size() { return this.entries.size; }
  get partial() { return this.doubts > 0 || this.adrift.size > 0; }
  get partialInbox() { return this.reviewDoubts > 0 || [...this.adrift.values()].some(f => f.ready); }
  decisions(): Iterable<Decided> { return this.decided.values(); }

  /** Counts over the live set, and how many of its items the stored totals count as well. */
  counts(filters: Filters): { groups: WorkCounts; listed: number } {
    if (!Object.keys(filters).length) return { groups: { ...this.groups }, listed: this.listed };
    // A scoped count passes over the set in memory; it reads no rows.
    const groups: WorkCounts = { yours: 0, working: 0, blocked: 0, done: 0 };
    let listed = 0;
    for (const entry of this.entries.values()) {
      if (!matches(entry.scope, filters, entry.branch)) continue;
      groups[entry.branch.group]++;
      listed += Number(entry.listed);
    }
    return { groups, listed };
  }
  children(ref: string, filters: Filters): Branch[] {
    return [...this.branches.get(ref) ?? []].flatMap(key => {
      const entry = this.entries.get(key)!;
      return matches(entry.scope, filters, entry.branch) ? [entry.branch] : [];
    });
  }

  /** Bring the set to `head`. An unchanged head costs nothing. */
  refresh(head: CoordinationHead, now: number) {
    const at = digest([head.storeId, head.storeEpoch, head.nodeId, this.input.operator, [...this.input.peers()].sort(),
      this.input.reader.readInternal(workMigrationPhase) === "spine_authoritative"]);
    const known = at === this.at && head.seq >= this.seq && head.auxSeq >= this.auxSeq && this.seq >= head.minSeq;
    if (known && head.seq === this.seq && head.auxSeq === this.auxSeq) return;
    const model = new Model(this.input, now);
    const changes = known && head.seq - this.seq <= MAX_LOG ? model.src.changes(this.seq, this.auxSeq, MAX_CHANGES) : undefined;
    // Until the set is whole again, a failed read must not leave part of it in use.
    this.at = "";
    if (changes) this.follow(model, changes);
    else this.load(model);
    this.at = at;
    this.seq = head.seq;
    this.auxSeq = head.auxSeq;
  }

  private load(model: Model) {
    for (const index of [this.entries, this.questions, this.owners, this.asked, this.dependents, this.swarms, this.swarmOf, this.faces,
      this.branches, this.loose, this.adrift, this.decided]) index.clear();
    this.groups = { yours: 0, working: 0, blocked: 0, done: 0 };
    this.listed = this.doubts = this.reviewDoubts = 0;
    const { src } = model;
    this.ask(model, src.openQuestions(this.input.operator));
    const work = [...src.openWork(), ...src.pendingAcceptance()];
    model.addWork(work);
    const runs = [...src.activeFlights(), ...src.readyFlights()];
    const owners = model.owners(runs);
    for (const run of runs) if (!model.getAsk(run.invocationId)) this.adrift.set(run.id, { ask: run.invocationId, ready: isReady(run) });
    const recent = src.recentAsks(RECENT_ASKS);
    this.build(model, new Set(work.map(w => w.id).concat(owners.work)), new Set(owners.asks.concat(recent)), new Set(recent));
  }

  private follow(model: Model, { spine, records }: { spine: { coll: string; id: string }[]; records: string[] }) {
    const { src } = model;
    const changed = (coll: string) => [...new Set(spine.flatMap(row => row.coll === coll ? row.id : []))];
    const stale = new Set<string>(), asks = new Set(changed("invocation"));
    const questions = new Set(records);
    const touch = (link: string) => {
      for (const key of this.owners.get(link) ?? []) stale.add(key);
      for (const id of this.asked.get(link) ?? []) questions.add(id);
    };

    const flights = changed("flight"), deliveries = changed("delivery");
    for (const id of flights) { touch("f" + id); this.adrift.delete(id); }
    for (const id of deliveries) touch("d" + id);
    for (const id of changed("message")) touch("m" + id);
    for (const id of changed("show")) touch("s" + id);
    const runs = src.flightAsks(flights);
    for (const { ask } of runs) asks.add(ask);
    for (const ask of src.deliveryAsks(deliveries)) asks.add(ask);
    // The newest asks count even before they have a flight.
    const recent = src.recentAsks(RECENT_ASKS);
    for (const id of recent) if (!this.owners.has("i" + id)) asks.add(id);
    model.loadAsks(asks);
    for (const id of asks) {
      touch("i" + id);
      const messageId = model.getAsk(id)?.messageId;
      if (messageId) touch("m" + messageId);
    }
    for (const { id, ask, active, ready } of runs) if ((active || ready) && !model.getAsk(ask)) this.adrift.set(id, { ask, ready: Boolean(ready) });
    for (const [id, { ask }] of this.adrift) if (model.getAsk(ask)) this.adrift.delete(id);

    const work = new Set([...changed("work"), ...records]);
    model.loadWork(work);
    for (const id of work) {
      const w = model.getWork(id);
      stale.add("w" + id);
      if (face(w) === this.faces.get(id)) continue;
      // Its needers, and every live member of the swarms it is or was in: a new link can open or close a loop.
      const swarms = new Set([id, workSwarmNodeOf(w)?.rootWorkId, this.swarmOf.get(id)]);
      this.swarmOf.delete(id);
      for (const key of this.dependents.get(id) ?? []) {
        stale.add(key);
        swarms.add(this.entries.get(key)!.swarm);
      }
      for (const root of swarms) for (const key of root ? this.swarms.get(root) ?? [] : []) stale.add(key);
    }

    const again = new Set<string>();
    for (const key of stale) {
      // Its asks may belong to another item now, or to none.
      for (const id of this.entries.get(key)?.asks ?? []) asks.add(id);
      if (key[0] === "w") again.add(key.slice(1)); else asks.add(key.slice(1));
      this.drop(key);
    }
    for (const id of questions) this.forget(id);
    this.ask(model, src.records(questions).filter((r): r is QuestionRecord =>
      r.kind === "question" && r.state === "open" && r.nextMoveOwnerId === this.input.operator));
    this.build(model, again, asks, new Set(recent));
  }

  /** Build these items and keep the live ones. */
  private build(model: Model, work: Set<string>, asks: Set<string>, recent: Set<string>) {
    const made = model.decisions.length;
    const nodes = model.materialize([...work], [...asks]);
    const decisions = new Map<string, Decided[]>();
    for (const row of model.decisions.slice(made)) {
      const list = decisions.get(row.subjectRef) ?? [];
      decisions.set(row.subjectRef, list);
      list.push({ row, scope: model.scopes.get(row.ref)! });
    }
    for (const node of nodes) this.keep(model, node, decisions, recent);
    for (const [id, root] of model.swarmOf) if (this.swarms.has(root)) this.swarmOf.set(id, root);
    for (const key of this.loose) if (!this.entries.get(key)!.asks.some(id => recent.has(id))) this.drop(key);
  }

  private keep(model: Model, { item }: CoordinationMapNode, decisions: Map<string, Decided[]>, recent: Set<string>) {
    const w = item.workId ? model.getWork(item.workId) : undefined;
    const key = w ? "w" + w.id : "a" + item.invocationId;
    const asks = w ? model.asksOf(w.id).map(a => a.id) : [item.invocationId!];
    const runs = asks.flatMap(id => model.runsOf(id));
    const pending = w?.acceptanceState === "pending";
    const ready = runs.some(isReady);
    const anchored = pending || ready || (w && w.state !== "done" && w.state !== "cancelled") || runs.some(run => ACTIVE.has(run.state));
    this.drop(key);
    // An ask that now names this item is no longer an item of its own.
    if (w) for (const id of asks) this.drop("a" + id);
    if (!anchored && !asks.some(id => recent.has(id))) return;
    const swarm = workSwarmNodeOf(w);
    const parent = w && model.rootOf(w);
    const show = taskSubjectOf({ ...w?.metadata, ...item.invocationId ? model.getAsk(item.invocationId)?.metadata : {} }.subject);
    const entry: Entry = {
      branch: branch(item), scope: model.scopes.get(item.ref)!, anchored: Boolean(anchored), asks,
      listed: Boolean(w) || !invocationWorkId(model.getAsk(item.invocationId!)!),
      partial: model.doubts.has(item.ref) || asks.some(id => model.doubts.has(id)), review: pending || ready,
      decisions: [...decisions.get(item.ref) ?? [], ...item.flightRef ? decisions.get(item.flightRef) ?? [] : []],
      links: [...asks.map(id => "i" + id), ...runs.map(run => "f" + run.id),
        ...asks.flatMap(id => model.hopsOf(id).map(hop => "d" + hop.deliveryId)), ...show ? ["s" + show.showId] : []],
      needs: [...new Set([...parent ? [parent] : [], ...swarm?.needs ?? [], ...swarm?.feedsBackTo ?? []])], swarm: swarm?.rootWorkId,
    };
    this.entries.set(key, entry);
    if (!anchored) this.loose.add(key);
    for (const link of entry.links) add(this.owners, link, key);
    for (const id of entry.needs) {
      add(this.dependents, id, key);
      this.faces.set(id, face(model.getWork(id)));
    }
    if (entry.swarm) {
      add(this.swarms, entry.swarm, key);
      this.faces.set(w!.id, face(w));
    }
    if (entry.branch.parentRef) add(this.branches, entry.branch.parentRef, key);
    for (const decided of entry.decisions) this.decided.set(decided.row.ref, decided);
    this.tally(entry, 1);
  }

  private drop(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.loose.delete(key);
    for (const link of entry.links) remove(this.owners, link, key);
    for (const id of entry.needs) {
      remove(this.dependents, id, key);
      if (!this.dependents.has(id) && !this.entries.get("w" + id)?.swarm) this.faces.delete(id);
    }
    if (entry.swarm) {
      remove(this.swarms, entry.swarm, key);
      if (!this.dependents.has(key.slice(1))) this.faces.delete(key.slice(1));
    }
    if (entry.branch.parentRef) remove(this.branches, entry.branch.parentRef, key);
    for (const { row } of entry.decisions) this.decided.delete(row.ref);
    this.tally(entry, -1);
  }

  private tally({ branch: { group }, listed, partial, review }: Entry, by: 1 | -1) {
    this.groups[group] += by;
    if (listed) this.listed += by;
    if (partial) this.doubts += by;
    if (partial && review) this.reviewDoubts += by;
  }

  private ask(model: Model, questions: QuestionRecord[]) {
    for (const { question, messageId, ask, decision } of model.questions(questions)) {
      const kept: Question = {
        decided: decision && { row: decision, scope: model.scopes.get(decision.ref)! },
        links: [...messageId ? ["m" + messageId] : [],
          ...ask ? ["i" + ask.id, ...model.runsOf(ask.id).map(run => "f" + run.id)] : []],
      };
      this.questions.set(question.id, kept);
      for (const link of kept.links) add(this.asked, link, question.id);
      if (kept.decided) this.decided.set(kept.decided.row.ref, kept.decided);
    }
  }

  private forget(id: string) {
    const question = this.questions.get(id);
    if (!question) return;
    this.questions.delete(id);
    for (const link of question.links) remove(this.asked, link, id);
    if (question.decided) this.decided.delete(question.decided.row.ref);
  }
}

/** The flag the Ready index holds, whatever else the record says. */
function isReady(run: { metadata?: Record<string, unknown> }) {
  return (run.metadata?.ready as { state?: unknown } | undefined)?.state === "ready";
}

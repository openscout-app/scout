/**
 * Work lifecycles.
 *
 * A lifecycle is a document: stations, the moves between them, and rules. The
 * runtime compiles it into a small state machine, and every work item that has
 * a placement is an instance of that machine. A station maps to exactly one
 * WorkItemState, so `state` stays the shared floor that every view agrees on and
 * the station adds the detail.
 *
 * Each move runs only deterministic checks (`decideWorkMove`). Judges are prose
 * criteria; a move into a station with judges is recorded as pending review, and
 * a reviewer agent settles it later on a heartbeat. No model runs on a move.
 */
import type { WorkItemRecord, WorkItemState } from "./collaboration.js";
import { isValidDerivedKind } from "./derived-records.js";
import type { ScoutAttribution } from "./common.js";

export const WORK_LIFECYCLE_SCHEMA = "openscout.work-lifecycle.v1" as const;

export type WorkStationId = string;

export const WORK_STATION_STEP_KINDS = [
  "agent_turn",
  "capture",
  "check",
  "integrate",
  "operator_gate",
] as const;

export type WorkStationStepKind = (typeof WORK_STATION_STEP_KINDS)[number];

export const WORK_STATION_STEP_REPLAY_POLICIES = ["safe", "reconcile_only"] as const;
export type WorkStationStepReplayPolicy = (typeof WORK_STATION_STEP_REPLAY_POLICIES)[number];

export function defaultWorkStepReplayPolicy(kind: WorkStationStepKind): WorkStationStepReplayPolicy {
  return kind === "capture" || kind === "check" ? "safe" : "reconcile_only";
}

/**
 * One deterministic runtime-registered step attached to a station.
 * Steps are memoized by `(workId, stepId, round, inputDigest)` so flaky
 * verification retries never re-run already-committed upstream agent turns.
 */
export interface WorkStationStep {
  id: string;
  kind: WorkStationStepKind;
  /** Earlier step IDs in the same station that must settle before this step runs. */
  needs?: string[];
  /** Content-addressed evidence kinds produced when this step settles. */
  produces?: string[];
  /** Physical host resource namespaces required only while this step runs. */
  resources?: string[];
  /** `safe` steps retry with backoff; `reconcile_only` steps adopt or surface `interrupted`. */
  replayPolicy?: WorkStationStepReplayPolicy;
  maxAttempts?: number;
  instructions?: string;
}

/** Deterministic predicates over the facts of a move. */
export type WorkLifecycleCheck =
  | { kind: "has_owner" }
  | { kind: "has_waiting_on" }
  | { kind: "has_note" }
  | { kind: "has_label"; label: string }
  | { kind: "lacks_label"; label: string }
  | { kind: "has_evidence"; evidence: string }
  | { kind: "evidence_current"; evidence: string }
  | { kind: "gate_open"; gate: string }
  | { kind: "approval_matches_round" }
  | { kind: "mover_is_owner" }
  | { kind: "mover_is_not_owner" }
  | { kind: "children_settled" }
  | { kind: "dependencies_settled" };

export type WorkLifecycleCheckKind = WorkLifecycleCheck["kind"];

/** What a failed check does to the move. */
export type WorkRuleEffect = "deny" | "hold" | "consult" | "advise";

export interface WorkLifecycleRule {
  id: string;
  check: WorkLifecycleCheck;
  effect: WorkRuleEffect;
  /** Shown to the mover when the check fails. */
  message: string;
  /** Recorded but not enforced: the outcome is kept, the verdict ignores it. */
  shadow?: boolean;
}

/** A prose criterion a reviewer agent applies on the heartbeat. */
export interface WorkLifecycleJudge {
  id: string;
  criterion: string;
}

/**
 * Makes one derived record (see derived-records.ts) for items in a station.
 * A station names what to make. Where an agent runs is optional: without a
 * project path the derivation stays pending, and any producer may pull it.
 */
export interface WorkStationDeriver {
  /** The derived record's kind, such as `presentation`. */
  kind: string;
  /** What to make, in prose. It becomes the agent's instructions. */
  instructions: string;
  /** A skill the agent loads, by name. */
  skill?: string;
  /** The project folder the agent starts in. Set it to have the runtime start the agent. */
  projectPath?: string;
  harness?: string;
  model?: string;
}

export interface WorkStation {
  id: WorkStationId;
  name: string;
  state: WorkItemState;
  purpose?: string;
  /** The station used for items in `state` that have no placement yet. */
  primary?: boolean;
  /** Checked on every move into this station. */
  rules?: WorkLifecycleRule[];
  /** Applied on the heartbeat to moves into this station. */
  judges?: WorkLifecycleJudge[];
  /** Derived records made for items while they sit in this station. */
  derive?: WorkStationDeriver[];
  /** Runtime-registered steps executed while an item sits in this station. */
  steps?: WorkStationStep[];
}

export interface WorkTransition {
  /** A station id, or "*" for any station. */
  from: WorkStationId | "*";
  to: WorkStationId;
  name?: string;
  rules?: WorkLifecycleRule[];
}

export interface WorkLifecycle {
  schema: typeof WORK_LIFECYCLE_SCHEMA;
  id: string;
  name: string;
  version: number;
  description?: string;
  /** Optional upper bound on revision rounds for cyclic stepped lifecycles. */
  maxRounds?: number;
  /** Column order. */
  stations: WorkStation[];
  transitions: WorkTransition[];
}

/** Where an item sits in a lifecycle. Stored on the work item. */
export interface WorkPlacement {
  lifecycleId: string;
  lifecycleVersion: number;
  station: WorkStationId;
  /** Increments on every recorded move; a review names the revision it judged. */
  revision: number;
  movedAt: number;
  /** Set while judges on the current station have not settled the move. */
  reviewPending?: boolean;
}

export interface WorkMoveEvidence {
  kind: string;
  ref: string;
  observedAt?: number;
}

export type WorkMoveVerdict = "allow" | "deny" | "hold" | "consult";

export interface WorkMoveReason {
  ruleId: string;
  scope: "transition" | "station" | "graph";
  check: WorkLifecycleCheckKind | "transition";
  outcome: "pass" | "fail";
  effect: WorkRuleEffect;
  message: string;
  shadow?: boolean;
}

/** The facts a decision read, snapshotted so a replay sees what the move saw. */
export interface WorkMoveFacts {
  state: WorkItemState;
  ownerId?: string | null;
  labels: string[];
  waitingOn: boolean;
  note: boolean;
  evidence: string[];
  children: { total: number; settled: number };
  dependencies?: { total: number; settled: number };
  currentRoundEvidence?: string[];
  openGates?: string[];
  approvalMatchesRound?: boolean;
  round?: number;
}

export interface WorkMoveDecision {
  verdict: WorkMoveVerdict;
  lifecycleId: string;
  lifecycleVersion: number;
  lifecycleHash: string;
  from: WorkStationId;
  to: WorkStationId;
  toState: WorkItemState;
  reasons: WorkMoveReason[];
  /** Judges that a reviewer applies later; empty means nothing to review. */
  judges: string[];
  review: "pending" | "not_needed";
  facts: WorkMoveFacts;
}

export type WorkMoveReviewStatus = "pending" | "not_needed" | "confirmed" | "reopened" | "consulted" | "stale";

/** One row of the move ledger. Denied and held moves are recorded too. */
export interface WorkMoveRecord {
  id: string;
  itemId: string;
  lifecycleId: string;
  lifecycleVersion: number;
  from: WorkStationId;
  to: WorkStationId;
  moverId: string;
  verdict: WorkMoveVerdict;
  decision: WorkMoveDecision;
  evidence: WorkMoveEvidence[];
  note?: string;
  /** The placement revision this move produced, when it was applied. */
  revision?: number;
  review: WorkMoveReviewStatus;
  reviewNote?: string;
  reviewedById?: string;
  reviewedAt?: number;
  createdAt: number;
}

export type WorkReviewVerdict = "confirm" | "reopen" | "consult";

// ---------------------------------------------------------------------------
// Validation and compilation

const WORK_ITEM_STATES: readonly WorkItemState[] = ["open", "working", "waiting", "review", "done", "cancelled"];
const CHECK_KINDS: readonly WorkLifecycleCheckKind[] = [
  "has_owner", "has_waiting_on", "has_note", "has_label", "lacks_label", "has_evidence",
  "evidence_current", "gate_open", "approval_matches_round",
  "mover_is_owner", "mover_is_not_owner", "children_settled", "dependencies_settled",
];
const EFFECTS: readonly WorkRuleEffect[] = ["deny", "hold", "consult", "advise"];
const STEP_EVIDENCE_KIND_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

function isTerminalState(state: WorkItemState): boolean {
  return state === "done" || state === "cancelled";
}

export function validateWorkLifecycle(doc: WorkLifecycle): string[] {
  const errors: string[] = [];
  if (doc.schema !== WORK_LIFECYCLE_SCHEMA) errors.push(`schema must be ${WORK_LIFECYCLE_SCHEMA}`);
  if (!doc.id?.trim()) errors.push("id is required");
  if (!doc.name?.trim()) errors.push("name is required");
  if (!Number.isInteger(doc.version) || doc.version < 1) errors.push("version must be a positive integer");
  if (doc.maxRounds !== undefined && (!Number.isInteger(doc.maxRounds) || doc.maxRounds < 1)) {
    errors.push("maxRounds must be a positive integer");
  }
  if (!Array.isArray(doc.stations) || doc.stations.length === 0) {
    errors.push("at least one station is required");
    return errors;
  }
  const ids = new Set<string>();
  const ruleIds = new Set<string>();
  const checkRule = (rule: WorkLifecycleRule, where: string) => {
    if (!rule.id?.trim()) errors.push(`${where}: rule id is required`);
    else if (ruleIds.has(rule.id)) errors.push(`${where}: duplicate rule id ${rule.id}`);
    else ruleIds.add(rule.id);
    if (!CHECK_KINDS.includes(rule.check?.kind)) errors.push(`${where}: unknown check ${String(rule.check?.kind)}`);
    if ((rule.check?.kind === "has_label" || rule.check?.kind === "lacks_label") && !rule.check.label?.trim()) errors.push(`${where}: ${rule.check.kind} needs a label`);
    if ((rule.check?.kind === "has_evidence" || rule.check?.kind === "evidence_current") && !rule.check.evidence?.trim()) errors.push(`${where}: ${rule.check.kind} needs an evidence kind`);
    if (rule.check?.kind === "gate_open" && !rule.check.gate?.trim()) errors.push(`${where}: gate_open needs a gate name`);
    if (!EFFECTS.includes(rule.effect)) errors.push(`${where}: unknown effect ${String(rule.effect)}`);
    if (!rule.message?.trim()) errors.push(`${where}: rule ${rule.id} needs a message`);
  };
  const primaries = new Map<WorkItemState, string>();
  for (const station of doc.stations) {
    if (!station.id?.trim()) { errors.push("station id is required"); continue; }
    if (station.id === "*") errors.push("station id * is reserved");
    if (ids.has(station.id)) errors.push(`duplicate station ${station.id}`);
    ids.add(station.id);
    if (!WORK_ITEM_STATES.includes(station.state)) errors.push(`station ${station.id}: unknown state ${String(station.state)}`);
    if (station.primary) {
      if (primaries.has(station.state)) errors.push(`station ${station.id}: state ${station.state} already has a primary station`);
      primaries.set(station.state, station.id);
    }
    for (const rule of station.rules ?? []) checkRule(rule, `station ${station.id}`);
    for (const judge of station.judges ?? []) {
      if (!judge.id?.trim() || !judge.criterion?.trim()) errors.push(`station ${station.id}: a judge needs an id and a criterion`);
    }
    const kinds = new Set<string>();
    for (const deriver of station.derive ?? []) {
      if (!isValidDerivedKind(deriver.kind)) errors.push(`station ${station.id}: derive kind ${String(deriver.kind)} must be lowercase letters, digits, dots, dashes or underscores`);
      else if (kinds.has(deriver.kind)) errors.push(`station ${station.id}: duplicate derive kind ${deriver.kind}`);
      else kinds.add(deriver.kind);
      if (!deriver.instructions?.trim()) errors.push(`station ${station.id}: derive ${String(deriver.kind)} needs instructions`);
      if (deriver.projectPath !== undefined && !deriver.projectPath.trim()) errors.push(`station ${station.id}: derive ${String(deriver.kind)} has an empty projectPath`);
    }
    const stepIds = new Set<string>();
    for (const step of station.steps ?? []) {
      if (!step.id?.trim()) {
        errors.push(`station ${station.id}: step id is required`);
        continue;
      }
      if (stepIds.has(step.id)) errors.push(`station ${station.id}: duplicate step ${step.id}`);
      stepIds.add(step.id);
      if (!WORK_STATION_STEP_KINDS.includes(step.kind)) {
        errors.push(`station ${station.id}: step ${step.id} has unknown kind ${String(step.kind)}`);
      }
      if (step.replayPolicy !== undefined && !WORK_STATION_STEP_REPLAY_POLICIES.includes(step.replayPolicy)) {
        errors.push(`station ${station.id}: step ${step.id} has unknown replayPolicy ${String(step.replayPolicy)}`);
      }
      if (step.maxAttempts !== undefined && (!Number.isInteger(step.maxAttempts) || step.maxAttempts < 1)) {
        errors.push(`station ${station.id}: step ${step.id} maxAttempts must be a positive integer`);
      }
      for (const evidenceKind of step.produces ?? []) {
        if (!STEP_EVIDENCE_KIND_PATTERN.test(evidenceKind)) {
          errors.push(`station ${station.id}: step ${step.id} produces invalid evidence kind ${String(evidenceKind)}`);
        }
      }
      for (const resource of step.resources ?? []) {
        if (!resource?.trim()) {
          errors.push(`station ${station.id}: step ${step.id} has an empty resource name`);
        }
      }
    }
    for (const step of station.steps ?? []) {
      for (const dep of step.needs ?? []) {
        if (!stepIds.has(dep)) {
          errors.push(`station ${station.id}: step ${step.id} needs unknown step ${dep}`);
        }
      }
    }
    if ((station.steps?.length ?? 0) > 0 && hasStepCycle(station.steps!)) {
      errors.push(`station ${station.id}: steps contain a dependency cycle`);
    }
  }
  for (const t of doc.transitions ?? []) {
    const where = `transition ${t.from}->${t.to}`;
    if (t.from !== "*" && !ids.has(t.from)) errors.push(`${where}: unknown station ${t.from}`);
    if (!ids.has(t.to)) errors.push(`${where}: unknown station ${t.to}`);
    for (const rule of t.rules ?? []) checkRule(rule, where);
  }
  if (errors.length) return errors;

  // Reject explicit self-loop transitions on stepped stations so they are never silently dropped.
  for (const transition of doc.transitions ?? []) {
    if (transition.from !== "*" && transition.from === transition.to) {
      const targetStation = doc.stations.find((s) => s.id === transition.to);
      if ((targetStation?.steps?.length ?? 0) > 0) {
        errors.push(`transition ${transition.from} -> ${transition.to}: self-loop on stepped station is not allowed`);
      }
    }
  }

  // Every station must be able to reach a terminal station: no item gets stuck.
  const machine = buildMachine(doc);
  for (const station of doc.stations) {
    if (!canReachTerminal(machine, station.id)) errors.push(`station ${station.id} cannot reach a done or cancelled station`);
  }

  // Stepped lifecycles cannot have unbounded automatic cycles: every cycle
  // touching a stepped station needs maxRounds, an operator_gate step, or judges.
  const hasAnySteps = doc.stations.some((s) => (s.steps?.length ?? 0) > 0);
  if (hasAnySteps && doc.maxRounds === undefined) {
    const unbounded = findUnboundedSteppedCycles(machine);
    for (const cycle of unbounded) {
      errors.push(`unbounded cycle across stepped stations (${cycle.join(" -> ")}): add an operator_gate step, judges, or maxRounds`);
    }
  }
  return errors;
}

function hasStepCycle(steps: readonly WorkStationStep[]): boolean {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string): boolean => {
    const current = state.get(id);
    if (current === "visiting") return true;
    if (current === "done") return false;
    state.set(id, "visiting");
    const step = byId.get(id);
    for (const dep of step?.needs ?? []) {
      if (visit(dep)) return true;
    }
    state.set(id, "done");
    return false;
  };
  for (const step of steps) {
    if (visit(step.id)) return true;
  }
  return false;
}

function stationHasHumanBrake(station: CompiledWorkStation): boolean {
  if ((station.judges?.length ?? 0) > 0) return true;
  return (station.steps ?? []).some((step) => step.kind === "operator_gate");
}

function findUnboundedSteppedCycles(stations: Map<WorkStationId, CompiledWorkStation>): WorkStationId[][] {
  const results: WorkStationId[][] = [];
  const seenKeys = new Set<string>();
  for (const start of stations.values()) {
    if ((start.steps?.length ?? 0) === 0 || stationHasHumanBrake(start)) continue;
    // BFS over non-brake stations to see if start can return to start without hitting a brake.
    const parent = new Map<WorkStationId, WorkStationId | null>();
    const queue: WorkStationId[] = [];
    for (const nextId of start.next.keys()) {
      const next = stations.get(nextId);
      if (!next || stationHasHumanBrake(next)) continue;
      if (nextId === start.id) {
        const key = `${start.id}->${start.id}`;
        if (!seenKeys.has(key)) { seenKeys.add(key); results.push([start.id, start.id]); }
        continue;
      }
      parent.set(nextId, start.id);
      queue.push(nextId);
    }
    while (queue.length) {
      const id = queue.shift()!;
      const node = stations.get(id);
      if (!node) continue;
      for (const nextId of node.next.keys()) {
        if (nextId === start.id) {
          const path: WorkStationId[] = [start.id];
          let cursor: WorkStationId | null = id;
          const tail: WorkStationId[] = [];
          while (cursor && cursor !== start.id) {
            tail.push(cursor);
            cursor = parent.get(cursor) ?? null;
          }
          path.push(...tail.reverse(), start.id);
          const canonicalKey = [...new Set(path)].sort().join(",");
          if (!seenKeys.has(canonicalKey)) {
            seenKeys.add(canonicalKey);
            results.push(path);
          }
          queue.length = 0;
          break;
        }
        const next = stations.get(nextId);
        if (!next || stationHasHumanBrake(next) || parent.has(nextId)) continue;
        parent.set(nextId, id);
        queue.push(nextId);
      }
    }
  }
  return results;
}

export interface CompiledWorkStation extends WorkStation {
  index: number;
  terminal: boolean;
  /** Reachable stations and the rules on each move. */
  next: Map<WorkStationId, WorkLifecycleRule[]>;
}

/** A lifecycle compiled into a state machine. Pure; safe to cache by hash. */
export interface CompiledWorkLifecycle {
  doc: WorkLifecycle;
  id: string;
  version: number;
  hash: string;
  stations: Map<WorkStationId, CompiledWorkStation>;
  order: WorkStationId[];
  /** The station for an item that has a state but no placement. */
  stationForState(state: WorkItemState): WorkStationId;
  can(from: WorkStationId, to: WorkStationId): boolean;
  nextStations(from: WorkStationId): WorkStationId[];
}

function buildMachine(doc: WorkLifecycle): Map<WorkStationId, CompiledWorkStation> {
  const stations = new Map<WorkStationId, CompiledWorkStation>();
  doc.stations.forEach((s, index) => stations.set(s.id, { ...s, index, terminal: isTerminalState(s.state), next: new Map() }));
  for (const t of doc.transitions) {
    const sources = t.from === "*" ? [...stations.keys()] : [t.from];
    for (const from of sources) {
      if (from === t.to) continue;
      const station = stations.get(from);
      if (!station) continue;
      const existing = station.next.get(t.to) ?? [];
      station.next.set(t.to, [...existing, ...(t.rules ?? [])]);
    }
  }
  return stations;
}

function canReachTerminal(stations: Map<WorkStationId, CompiledWorkStation>, start: WorkStationId): boolean {
  const seen = new Set<WorkStationId>();
  const queue = [start];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const station = stations.get(id);
    if (!station) continue;
    if (station.terminal) return true;
    queue.push(...station.next.keys());
  }
  return false;
}

/** Stable short hash of the document (FNV-1a over canonical JSON). */
export function hashWorkLifecycle(doc: WorkLifecycle): string {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value as Record<string, unknown>).sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  };
  let h = 0x811c9dc5;
  const text = canonical(doc);
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function compileWorkLifecycle(doc: WorkLifecycle): CompiledWorkLifecycle {
  const errors = validateWorkLifecycle(doc);
  if (errors.length) throw new Error(`invalid work lifecycle ${doc.id}: ${errors.join("; ")}`);
  const stations = buildMachine(doc);
  const order = doc.stations.map((s) => s.id);
  const byState = new Map<WorkItemState, WorkStationId>();
  for (const s of doc.stations) if (s.primary) byState.set(s.state, s.id);
  for (const s of doc.stations) if (!byState.has(s.state)) byState.set(s.state, s.id);
  return {
    doc,
    id: doc.id,
    version: doc.version,
    hash: hashWorkLifecycle(doc),
    stations,
    order,
    stationForState(state) {
      const id = byState.get(state);
      if (id) return id;
      // A lifecycle without a station for this state: fall back to the first
      // station whose state is terminal-equal, else the first station.
      const fallback = doc.stations.find((s) => isTerminalState(s.state) === isTerminalState(state));
      return (fallback ?? doc.stations[0]!).id;
    },
    can(from, to) {
      return stations.get(from)?.next.has(to) ?? false;
    },
    nextStations(from) {
      return order.filter((id) => stations.get(from)?.next.has(id));
    },
  };
}

/**
 * The lifecycle as an XState v5 machine config, for visualizers and for anyone
 * who wants to run it with XState. Events are `MOVE.<station>`; rules become
 * named guards, and judges become tags.
 */
export function workLifecycleToXState(machine: CompiledWorkLifecycle, initial?: WorkStationId): Record<string, unknown> {
  const states: Record<string, unknown> = {};
  for (const id of machine.order) {
    const s = machine.stations.get(id)!;
    const on: Record<string, unknown> = {};
    for (const [to, rules] of s.next) {
      const entry = machine.stations.get(to)?.rules ?? [];
      const guards = [...rules, ...entry].filter((r) => r.effect !== "advise").map((r) => r.id);
      on[`MOVE.${to}`] = guards.length ? { target: to, guard: { type: "rules", params: { rules: guards } } } : { target: to };
    }
    states[id] = {
      description: s.purpose ?? s.name,
      tags: [s.state, ...(s.judges ?? []).map((j) => `judge:${j.id}`)],
      meta: {
        name: s.name,
        state: s.state,
        ...(s.steps?.length ? { steps: s.steps.map((step) => ({ id: step.id, kind: step.kind })) } : {}),
      },
      on,
      ...(s.terminal && s.next.size === 0 ? { type: "final" } : {}),
    };
  }
  return { id: machine.id, version: String(machine.version), initial: initial ?? machine.stationForState("open"), states };
}

// ---------------------------------------------------------------------------
// Deciding a move

export interface WorkMoveInput {
  item: Pick<WorkItemRecord, "state" | "ownerId" | "labels" | "waitingOn"> & { placement?: WorkPlacement | null };
  to: WorkStationId;
  moverId: string;
  note?: string;
  evidence?: WorkMoveEvidence[];
  /** Waiting reason supplied with the move, counted as waitingOn. */
  waitingOn?: unknown;
  children?: Array<{ state: WorkItemState }>;
  /** Upstream sibling/dependency work items checked by `dependencies_settled`. */
  dependencies?: Array<{ state: WorkItemState }>;
  /** Active (non-superseded) evidence kinds recorded for the item's current round. */
  currentRoundEvidence?: string[];
  /** Run-level open gate names (e.g. `calibration_approved`) checked by `gate_open`. */
  openGates?: string[];
  /** True when an active approval exists matching the item's current round and proof digest. */
  approvalMatchesRound?: boolean;
  /** Current revision round (checked against `lifecycle.maxRounds` when moving into a stepped station). */
  round?: number;
}

export function workMoveFacts(input: WorkMoveInput): WorkMoveFacts {
  const children = input.children ?? [];
  const base: WorkMoveFacts = {
    state: input.item.state,
    ownerId: input.item.ownerId ?? null,
    labels: [...(input.item.labels ?? [])],
    waitingOn: Boolean(input.waitingOn ?? input.item.waitingOn),
    note: Boolean(input.note?.trim()),
    evidence: [...new Set((input.evidence ?? []).map((e) => e.kind))],
    children: { total: children.length, settled: children.filter((c) => isTerminalState(c.state)).length },
  };
  if (input.dependencies !== undefined) {
    base.dependencies = {
      total: input.dependencies.length,
      settled: input.dependencies.filter((d) => isTerminalState(d.state)).length,
    };
  }
  if (input.currentRoundEvidence !== undefined) {
    base.currentRoundEvidence = [...new Set(input.currentRoundEvidence)];
  }
  if (input.openGates !== undefined) {
    base.openGates = [...new Set(input.openGates)];
  }
  if (input.approvalMatchesRound !== undefined) {
    base.approvalMatchesRound = input.approvalMatchesRound;
  }
  if (input.round !== undefined) {
    base.round = input.round;
  }
  return base;
}

function runCheck(check: WorkLifecycleCheck, facts: WorkMoveFacts, moverId: string): boolean {
  switch (check.kind) {
    case "has_owner": return Boolean(facts.ownerId);
    case "has_waiting_on": return facts.waitingOn;
    case "has_note": return facts.note;
    case "has_label": return facts.labels.includes(check.label);
    case "lacks_label": return !facts.labels.includes(check.label);
    case "has_evidence": return facts.evidence.includes(check.evidence);
    case "evidence_current": return (facts.currentRoundEvidence ?? []).includes(check.evidence);
    case "gate_open": return (facts.openGates ?? []).includes(check.gate);
    case "approval_matches_round": return facts.approvalMatchesRound === true;
    case "mover_is_owner": return Boolean(facts.ownerId) && facts.ownerId === moverId;
    case "mover_is_not_owner": return !facts.ownerId || facts.ownerId !== moverId;
    case "children_settled": return facts.children.settled === facts.children.total;
    case "dependencies_settled":
      return facts.dependencies ? facts.dependencies.settled === facts.dependencies.total : true;
  }
}

const VERDICT_RANK: Record<WorkMoveVerdict, number> = { allow: 0, hold: 1, consult: 2, deny: 3 };

/**
 * The station an item is in now. `state` is the floor: a placement counts only
 * while its station still maps to the item's state, so a writer that changes
 * `state` without a move (an older client, a flight ending) moves the card to
 * the primary station for the new state instead of leaving it stale.
 */
export function currentWorkStation(machine: CompiledWorkLifecycle, item: WorkMoveInput["item"]): WorkStationId {
  const placed = item.placement;
  const station = placed && placed.lifecycleId === machine.id ? machine.stations.get(placed.station) : undefined;
  if (station && station.state === item.state) return station.id;
  return machine.stationForState(item.state);
}

/** Read the placement a runtime stored in work item metadata. */
export function workPlacementOf(record: { metadata?: Record<string, unknown> | null }): WorkPlacement | null {
  const value = record.metadata?.workPlacement as WorkPlacement | undefined;
  if (!value || typeof value !== "object" || typeof value.lifecycleId !== "string" || typeof value.station !== "string") return null;
  return value;
}

// ---------------------------------------------------------------------------
// Runtime API shapes

export interface WorkMoveRequest {
  workId: string;
  to: WorkStationId;
  actorId?: string;
  attribution?: ScoutAttribution;
  note?: string;
  evidence?: WorkMoveEvidence[];
  /** A waiting reason, required by stations that map to `waiting`. */
  waitingOn?: { kind?: string; label: string; targetId?: string };
  /**
   * Claim the item before the checks run: the mover becomes the owner under a
   * lease. Fails with a conflict when someone else holds an active claim.
   */
  claim?: boolean;
  /** The mover's session, recorded on the claim. */
  sessionAddress?: string;
  /** Lease length for the claim. */
  leaseMs?: number;
  /** Decide without recording anything. */
  dryRun?: boolean;
}

export interface WorkMoveResponse {
  decision: WorkMoveDecision;
  /** Absent for a dry run and for a denied move. */
  move?: WorkMoveRecord;
  applied: boolean;
}

export interface WorkReviewRequest {
  workId: string;
  moveId: string;
  verdict: WorkReviewVerdict;
  /** The placement revision the reviewer judged; a later move makes the review stale. */
  revision: number;
  actorId?: string;
  attribution?: ScoutAttribution;
  note?: string;
}

export interface WorkReviewResponse {
  move: WorkMoveRecord;
  status: WorkMoveReviewStatus;
  /** Set when a reopen moved the item. */
  station?: WorkStationId;
}

export interface WorkLifecycleSummary {
  lifecycle: WorkLifecycle;
  hash: string;
  builtIn: boolean;
  /** The XState export, for visualizers. */
  machine: Record<string, unknown>;
}

/**
 * Decide a move with deterministic checks only. Gates combine strictest-first:
 * deny, then consult, then hold, then allow. Advise and shadow rules are kept
 * as reasons and never change the verdict.
 */
export function decideWorkMove(machine: CompiledWorkLifecycle, input: WorkMoveInput): WorkMoveDecision {
  const from = currentWorkStation(machine, input.item);
  const facts = workMoveFacts(input);
  const target = machine.stations.get(input.to);
  const base = {
    lifecycleId: machine.id,
    lifecycleVersion: machine.version,
    lifecycleHash: machine.hash,
    from,
    to: input.to,
    facts,
  };
  if (!target) {
    return { ...base, verdict: "deny", toState: input.item.state, judges: [], review: "not_needed",
      reasons: [{ ruleId: "graph", scope: "graph", check: "transition", outcome: "fail", effect: "deny", message: `No station ${input.to} in ${machine.id}.` }] };
  }
  if (from === input.to) {
    return { ...base, verdict: "deny", toState: target.state, judges: [], review: "not_needed",
      reasons: [{ ruleId: "graph", scope: "graph", check: "transition", outcome: "fail", effect: "deny", message: `Already in ${target.name}.` }] };
  }
  if (!machine.can(from, input.to)) {
    const fromName = machine.stations.get(from)?.name ?? from;
    return { ...base, verdict: "deny", toState: target.state, judges: [], review: "not_needed",
      reasons: [{ ruleId: "graph", scope: "graph", check: "transition", outcome: "fail", effect: "deny", message: `${fromName} cannot move to ${target.name}.` }] };
  }
  if (
    machine.doc.maxRounds !== undefined
    && input.round !== undefined
    && input.round > machine.doc.maxRounds
    && (target.steps?.length ?? 0) > 0
  ) {
    return {
      ...base,
      verdict: "deny",
      toState: target.state,
      judges: [],
      review: "not_needed",
      reasons: [{
        ruleId: "max_rounds",
        scope: "graph",
        check: "transition",
        outcome: "fail",
        effect: "deny",
        message: `Round ${input.round} exceeds lifecycle maxRounds (${machine.doc.maxRounds}).`,
      }],
    };
  }
  const reasons: WorkMoveReason[] = [];
  let verdict: WorkMoveVerdict = "allow";
  const apply = (rules: WorkLifecycleRule[], scope: "transition" | "station") => {
    for (const rule of rules) {
      const pass = runCheck(rule.check, facts, input.moverId);
      reasons.push({ ruleId: rule.id, scope, check: rule.check.kind, outcome: pass ? "pass" : "fail", effect: rule.effect, message: rule.message, ...(rule.shadow ? { shadow: true } : {}) });
      if (pass || rule.shadow || rule.effect === "advise") continue;
      const effect = rule.effect as WorkMoveVerdict;
      if (VERDICT_RANK[effect] > VERDICT_RANK[verdict]) verdict = effect;
    }
  };
  apply(machine.stations.get(from)!.next.get(input.to) ?? [], "transition");
  apply(target.rules ?? [], "station");
  const judges = (target.judges ?? []).map((j) => j.id);
  return {
    ...base,
    verdict,
    toState: target.state,
    reasons,
    judges,
    review: verdict === "allow" && judges.length ? "pending" : "not_needed",
  };
}

// ---------------------------------------------------------------------------
// The shipped example. One example among many; not the product.

export const DEFAULT_WORK_LIFECYCLE: WorkLifecycle = {
  schema: WORK_LIFECYCLE_SCHEMA,
  id: "scout.default",
  name: "Default",
  version: 1,
  description: "An example lifecycle. Agents move their own work; review is a station with rules, not an approval.",
  stations: [
    { id: "backlog", name: "Backlog", state: "open", purpose: "Captured, not yet planned." },
    { id: "ready", name: "Ready", state: "open", primary: true, purpose: "Planned and ready to start." },
    {
      id: "doing", name: "Doing", state: "working", purpose: "Someone is working on it.",
      rules: [{ id: "doing-by-owner", check: { kind: "mover_is_owner" }, effect: "hold", message: "Only the owner starts it. Claim it first." }],
    },
    {
      id: "waiting", name: "Waiting", state: "waiting", purpose: "Blocked on something named.",
      rules: [{ id: "waiting-names-blocker", check: { kind: "has_waiting_on" }, effect: "deny", message: "Say what it is waiting on." }],
    },
    { id: "review", name: "In review", state: "review", purpose: "Done by the owner; another agent checks it." },
    {
      id: "done", name: "Done", state: "done", purpose: "Delivered.",
      rules: [{ id: "done-children-settled", check: { kind: "children_settled" }, effect: "hold", message: "Settle the sub-items first." }],
      judges: [{ id: "definition-of-done", criterion: "The change is merged or delivered, the question of whoever asked is answered, and any follow-up that was promised exists as its own item." }],
    },
    {
      id: "dropped", name: "Dropped", state: "cancelled", purpose: "Not doing it.",
      rules: [{ id: "dropped-has-reason", check: { kind: "has_note" }, effect: "deny", message: "Say why it is dropped." }],
    },
  ],
  transitions: [
    { from: "backlog", to: "ready" },
    { from: "ready", to: "backlog" },
    { from: "backlog", to: "doing" },
    { from: "ready", to: "doing" },
    { from: "doing", to: "ready" },
    { from: "doing", to: "waiting" },
    { from: "waiting", to: "doing" },
    { from: "doing", to: "review" },
    { from: "review", to: "doing", name: "Send back" },
    { from: "review", to: "done" },
    { from: "doing", to: "done" },
    { from: "done", to: "doing", name: "Reopen" },
    { from: "*", to: "dropped" },
    { from: "dropped", to: "backlog", name: "Restore" },
  ],
};

export const DESIGN_SWEEP_WORK_LIFECYCLE: WorkLifecycle = {
  schema: WORK_LIFECYCLE_SCHEMA,
  id: "scout.design-sweep",
  name: "Design Sweep",
  version: 1,
  maxRounds: 5,
  description: "Multi-page visual redesign with a representative page calibration gate, memoized capture and check steps, and serial integration.",
  stations: [
    { id: "inventory", name: "Inventory", state: "open", primary: true, purpose: "Pages inventoried with baseline before screenshots." },
    { id: "ready", name: "Ready", state: "open", purpose: "Sibling pages queued until the representative page calibration gate opens." },
    {
      id: "authoring",
      name: "Authoring",
      state: "working",
      primary: true,
      purpose: "Agent edits the page in an isolated worktree and commits.",
      rules: [
        { id: "sweep-authoring-owner", check: { kind: "mover_is_owner" }, effect: "hold", message: "Only the owner starts authoring. Claim it first." },
      ],
      steps: [
        {
          id: "author",
          kind: "agent_turn",
          produces: ["commit"],
          replayPolicy: "reconcile_only",
          maxAttempts: 1,
          instructions: "Apply the brief (and approved direction when present) in an isolated worktree and commit the changes.",
        },
      ],
    },
    {
      id: "verifying",
      name: "Verifying",
      state: "working",
      purpose: "Capture updated screenshots and run checks under host resource leases.",
      rules: [
        { id: "sweep-commit-current", check: { kind: "evidence_current", evidence: "commit" }, effect: "hold", message: "Commit current round changes before verification." },
      ],
      steps: [
        {
          id: "capture",
          kind: "capture",
          produces: ["screenshot.after"],
          resources: ["port:devserver", "capture:screen"],
          replayPolicy: "safe",
          maxAttempts: 3,
          instructions: "Capture the updated page screenshot against the frozen capture settings.",
        },
        {
          id: "check",
          kind: "check",
          needs: ["capture"],
          produces: ["check_result"],
          replayPolicy: "safe",
          maxAttempts: 3,
          instructions: "Run deterministic layout, typecheck, and visual verification checks.",
        },
      ],
    },
    {
      id: "waiting",
      name: "Waiting",
      state: "waiting",
      primary: true,
      purpose: "Blocked on a named dependency or operator input.",
      rules: [
        { id: "sweep-waiting-blocker", check: { kind: "has_waiting_on" }, effect: "deny", message: "Say what the page is waiting on." },
      ],
    },
    {
      id: "review",
      name: "Review",
      state: "review",
      primary: true,
      purpose: "Visual comparison ready for operator approval or revision.",
      rules: [
        { id: "sweep-review-screenshot", check: { kind: "evidence_current", evidence: "screenshot.after" }, effect: "hold", message: "Capture a fresh screenshot for the current round before review." },
        { id: "sweep-review-checks", check: { kind: "evidence_current", evidence: "check_result" }, effect: "hold", message: "Run verification checks for the current round before review." },
      ],
      steps: [
        {
          id: "approve",
          kind: "operator_gate",
          produces: ["approval"],
          replayPolicy: "reconcile_only",
          maxAttempts: 1,
          instructions: "Review the before and after comparison and approve or request a revision.",
        },
      ],
    },
    {
      id: "approved",
      name: "Approved",
      state: "review",
      purpose: "Approved for the current round and queued for serial integration.",
      rules: [
        { id: "sweep-approval-matches-round", check: { kind: "approval_matches_round" }, effect: "deny", message: "Approval must match the current round proof digest." },
      ],
    },
    {
      id: "integrating",
      name: "Integrating",
      state: "working",
      purpose: "Serial integration under the repository integration lock.",
      rules: [
        { id: "sweep-integrate-deps", check: { kind: "dependencies_settled" }, effect: "hold", message: "Wait for upstream dependencies to settle before integrating." },
      ],
      steps: [
        {
          id: "integrate",
          kind: "integrate",
          produces: ["branch", "commit"],
          resources: ["repo:integrate"],
          replayPolicy: "reconcile_only",
          maxAttempts: 1,
          instructions: "Merge the approved branch serially under the repository integration lock.",
        },
      ],
    },
    {
      id: "done",
      name: "Done",
      state: "done",
      primary: true,
      purpose: "Integrated and verified.",
      rules: [
        { id: "sweep-done-children", check: { kind: "children_settled" }, effect: "hold", message: "Settle all child pages before closing the sweep." },
      ],
    },
    {
      id: "dropped",
      name: "Dropped",
      state: "cancelled",
      primary: true,
      purpose: "Excluded from this sweep.",
      rules: [
        { id: "sweep-dropped-reason", check: { kind: "has_note" }, effect: "deny", message: "Say why this page is dropped." },
      ],
    },
  ],
  transitions: [
    { from: "inventory", to: "authoring", name: "Start representative page" },
    { from: "inventory", to: "ready", name: "Queue sibling page" },
    {
      from: "ready",
      to: "authoring",
      name: "Start sibling page",
      rules: [
        { id: "sweep-calibration-gate", check: { kind: "gate_open", gate: "calibration_approved" }, effect: "hold", message: "Wait for the representative page calibration gate to open." },
      ],
    },
    { from: "authoring", to: "verifying" },
    { from: "authoring", to: "waiting" },
    { from: "waiting", to: "authoring" },
    { from: "verifying", to: "authoring", name: "Fix failed checks" },
    { from: "verifying", to: "review" },
    { from: "review", to: "authoring", name: "Request revision" },
    { from: "review", to: "approved", name: "Approve" },
    { from: "approved", to: "integrating" },
    { from: "integrating", to: "done" },
    { from: "integrating", to: "authoring", name: "Resolve integration conflict" },
    { from: "*", to: "dropped" },
    { from: "dropped", to: "inventory", name: "Restore" },
  ],
};

export const DEV_REVIEW_WORK_LIFECYCLE: WorkLifecycle = {
  schema: WORK_LIFECYCLE_SCHEMA,
  id: "scout.dev-review",
  name: "Dev Review",
  version: 1,
  maxRounds: 5,
  description: "Engineering workflow with memoized verification checks and operator review rounds.",
  stations: [
    { id: "backlog", name: "Backlog", state: "open", purpose: "Captured, not yet planned." },
    { id: "ready", name: "Ready", state: "open", primary: true, purpose: "Planned and ready to pick up." },
    {
      id: "authoring",
      name: "Authoring",
      state: "working",
      primary: true,
      purpose: "Agent implements the change in an isolated worktree.",
      rules: [
        { id: "dev-authoring-owner", check: { kind: "mover_is_owner" }, effect: "hold", message: "Only the owner starts authoring. Claim it first." },
      ],
      steps: [
        {
          id: "author",
          kind: "agent_turn",
          produces: ["commit"],
          replayPolicy: "reconcile_only",
          maxAttempts: 1,
          instructions: "Implement the requested change in an isolated worktree and commit.",
        },
      ],
    },
    {
      id: "verifying",
      name: "Verifying",
      state: "working",
      purpose: "Run deterministic tests and checks against the committed head.",
      rules: [
        { id: "dev-commit-current", check: { kind: "evidence_current", evidence: "commit" }, effect: "hold", message: "Commit current round changes before running checks." },
      ],
      steps: [
        {
          id: "check",
          kind: "check",
          produces: ["check_result"],
          replayPolicy: "safe",
          maxAttempts: 3,
          instructions: "Run tests, lint, and typecheck against the committed head.",
        },
      ],
    },
    {
      id: "waiting",
      name: "Waiting",
      state: "waiting",
      primary: true,
      purpose: "Blocked on something named.",
      rules: [
        { id: "dev-waiting-blocker", check: { kind: "has_waiting_on" }, effect: "deny", message: "Say what it is waiting on." },
      ],
    },
    {
      id: "review",
      name: "Review",
      state: "review",
      primary: true,
      purpose: "Diff and checks ready for review.",
      rules: [
        { id: "dev-review-checks", check: { kind: "evidence_current", evidence: "check_result" }, effect: "hold", message: "Run checks for the current round before review." },
      ],
      steps: [
        {
          id: "approve",
          kind: "operator_gate",
          produces: ["approval"],
          replayPolicy: "reconcile_only",
          maxAttempts: 1,
          instructions: "Review the diff and check results, then approve or request revision.",
        },
      ],
    },
    {
      id: "done",
      name: "Done",
      state: "done",
      primary: true,
      purpose: "Approved and delivered.",
      rules: [
        { id: "dev-done-approval", check: { kind: "approval_matches_round" }, effect: "hold", message: "Approval must match the current round before closing." },
        { id: "dev-done-children", check: { kind: "children_settled" }, effect: "hold", message: "Settle the sub-items first." },
      ],
    },
    {
      id: "dropped",
      name: "Dropped",
      state: "cancelled",
      primary: true,
      purpose: "Not doing it.",
      rules: [
        { id: "dev-dropped-reason", check: { kind: "has_note" }, effect: "deny", message: "Say why it is dropped." },
      ],
    },
  ],
  transitions: [
    { from: "backlog", to: "ready" },
    { from: "ready", to: "backlog" },
    { from: "backlog", to: "authoring" },
    { from: "ready", to: "authoring" },
    { from: "authoring", to: "waiting" },
    { from: "waiting", to: "authoring" },
    { from: "authoring", to: "verifying" },
    { from: "verifying", to: "authoring", name: "Fix failed checks" },
    { from: "verifying", to: "review" },
    { from: "review", to: "authoring", name: "Request revision" },
    { from: "review", to: "done", name: "Approve and close" },
    { from: "*", to: "dropped" },
    { from: "dropped", to: "backlog", name: "Restore" },
  ],
};

export const BUILTIN_WORK_LIFECYCLES: readonly WorkLifecycle[] = [
  DEFAULT_WORK_LIFECYCLE,
  DESIGN_SWEEP_WORK_LIFECYCLE,
  DEV_REVIEW_WORK_LIFECYCLE,
];

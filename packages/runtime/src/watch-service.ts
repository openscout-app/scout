/**
 * Watchers on one runtime: look on an interval, start a pass only when the
 * scope changed, settle its answer, and stop with the mission.
 */

import {
  SCOUT_WATCHER_ROLE_ID,
  parseWatchAnswer,
  type AgentEndpoint,
  type ControlEvent,
  type FlightRecord,
  type InvocationRequest,
  type ScoutDeliverRequest,
  type ScoutDeliverResponse,
  type ScoutId,
  type ScoutRoleAssignment,
  type ScoutRoleAssignmentScope,
  type ScoutRoleSlot,
  type WatchBinding,
  type WatchPoint,
  type WatchStatus,
} from "@openscout/protocol";

import { assignRole, getRoleAssignment, listRoleAssignments, revokeRole } from "./assigned-roles-store.js";
import type { CrewReachabilityChecker, LoadedCrewState } from "./crew.js";
import { ROLE_PASS_REQUESTER_ID } from "./role-pass-runner.js";
import { RolePassError, type RolePassEnsureResult } from "./role-pass-scheduler.js";
import { readRoleSlot, writeRoleSlot } from "./role-slots-store.js";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import { observeWatch, readLanePatch, readWatchLanes, type WatchObservation, type WatchSources } from "./watch-facts.js";
import {
  buildWatchPacket,
  settleWatchAnswer,
  watchDeliverRequest,
  watchFindingMessage,
  watchSlotSentences,
  watchSteerMessage,
  type WatchSessionSummary,
} from "./watch-pass.js";
import { canonicalPath } from "./watch-paths.js";
import { WatchSetupError, bindWatch, readWatchInstructions, watchBindingOf, watchHolderId } from "./watch-setup.js";
import {
  emptyWatchState,
  readWatchState,
  readWatchStates,
  writeWatchState,
  type WatchOutboxMessage,
  type WatchState,
} from "./watch-state-store.js";

const SWEEP_MS = 60_000;
/** Looks in a row that may fail on the same change before the watcher waits for a new one. */
const FAILURES_MAX = 3;
const DELIVERY_ATTEMPTS_MAX = 3;
const PATCH_CHARS_MAX = 16_000;
const TERMINAL_FLIGHTS = new Set(["completed", "failed", "cancelled"]);

export interface WatchServiceDeps {
  nodeId: string;
  operatorActorId: ScoutId;
  openDb(): ControlPlaneSqliteDatabase | null;
  sources: WatchSources;
  /** Summaries of the sessions in scope, from the runtime's radar read. */
  sessions(scope: WatchObservation["scope"]): Promise<WatchSessionSummary[]>;
  /** The project a mission runs in, when the runtime knows it. */
  missionProject(missionId: ScoutId): string | undefined;
  /** The latest pass of an assignment and the flight that carries it. */
  latestPass(assignmentId: ScoutId): { invocation: InvocationRequest; flight: FlightRecord } | null;
  deliver(request: ScoutDeliverRequest): Promise<ScoutDeliverResponse>;
  publishWritten(slot: ScoutRoleSlot): void;
  crew?: { state?(projectRoot: string): LoadedCrewState; checker?: CrewReachabilityChecker };
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  warn?: (message: string, error?: unknown) => void;
}

/** Why a look was asked for. Only `manual` starts a pass when nothing changed. */
export type WatchLookReason = "cadence" | "check" | "manual";

export interface WatchAttachInput {
  watch?: unknown;
  scope: ScoutRoleAssignmentScope;
  /** Needed for a mission whose project the runtime does not know. */
  projectRoot?: string;
  agentId?: string;
  assignedById: ScoutId;
  enforceSingleHolder?: boolean;
  /** `crew` when the project's crew.json declares it, so `scout crew arm` can also take it away. */
  source?: "crew";
}

export class WatchService {
  private timer: unknown = null;
  private stopped = false;
  private sweeping: Promise<void> | null = null;
  /** One look at a time for each assignment. */
  private readonly looking = new Map<ScoutId, Promise<RolePassEnsureResult>>();
  private readonly flushing = new Set<ScoutId>();

  constructor(private readonly deps: WatchServiceDeps) {}

  /** Start once the runtime has loaded its records: a look at half-loaded records would report false changes. */
  start(): void {
    if (this.stopped || this.timer != null) return;
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.sweep().finally(() => this.start());
    }, SWEEP_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer != null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  /** Resolve a watch without attaching it. Used by the dry run too. */
  async bind(input: Pick<WatchAttachInput, "watch" | "scope" | "projectRoot">): Promise<WatchBinding> {
    const { scope } = input;
    const projectRoot = scope.kind === "project" ? scope.projectRoot
      : input.projectRoot ?? (scope.kind === "mission" ? this.deps.missionProject(scope.missionId) : undefined);
    if (scope.kind !== "agent" && !projectRoot) {
      throw new WatchSetupError("the runtime does not know which project this mission runs in. Add --project <root>.");
    }
    return bindWatch({
      request: input.watch ?? {},
      scope: scope.kind,
      projectRoot: projectRoot ?? "",
      state: projectRoot ? this.deps.crew?.state?.(canonicalPath(projectRoot)) : undefined,
      checker: this.deps.crew?.checker,
    });
  }

  async attach(input: WatchAttachInput): Promise<ScoutRoleAssignment> {
    if (input.scope.kind === "mission") {
      const mission = this.deps.sources.record(input.scope.missionId);
      if (mission?.kind !== "work_item") throw new WatchSetupError(`no work item ${input.scope.missionId}`, 404);
      if (mission.state === "done" || mission.state === "cancelled") throw new WatchSetupError(`mission ${mission.id} is already ${mission.state}`, 409);
    }
    return this.attachBound(input, await this.bind(input));
  }

  /** Attach a binding resolved earlier, so what a plan previewed is what runs. */
  attachBound(input: Omit<WatchAttachInput, "watch" | "projectRoot">, binding: WatchBinding): ScoutRoleAssignment {
    const db = this.deps.openDb();
    if (!db) throw new Error("control-plane roles store not open");
    const agentId = input.agentId?.trim() || watchHolderId(binding.setup);
    const active = new Set(listRoleAssignments(db, { roleId: SCOUT_WATCHER_ROLE_ID, agentId, activeOnly: true, limit: 500 }).map((entry) => entry.id));
    const assignment = assignRole(db, {
      roleId: SCOUT_WATCHER_ROLE_ID,
      agentId,
      scope: input.scope.kind === "project" ? { kind: "project", projectRoot: binding.projectRoot } : input.scope,
      assignedById: input.assignedById,
      ...(input.enforceSingleHolder === undefined ? {} : { enforceSingleHolder: input.enforceSingleHolder }),
      metadata: { watch: binding, ...(input.source ? { source: input.source } : {}) },
      assignedAt: this.deps.now(),
    });
    // A watcher that was off starts from now. One that was on keeps what it saw.
    if (!active.has(assignment.id)) {
      const { told, clues, openPoints } = readWatchState(db, assignment.id);
      writeWatchState(db, assignment.id, { ...emptyWatchState(), told, clues, openPoints }, this.deps.now());
    }
    // Record the baseline now, so nothing that lands in the first interval is missed.
    void this.look(assignment.id, "cadence").catch((error) => this.deps.warn?.(`[openscout-runtime] watcher ${assignment.id} could not record its baseline`, error));
    return assignment;
  }

  noteEvent(event: ControlEvent): void {
    if (event.kind !== "collaboration.upserted") return;
    const { record } = event.payload;
    if (record.kind !== "work_item" || (record.state !== "done" && record.state !== "cancelled")) return;
    const db = this.deps.openDb();
    if (!db) return;
    for (const assignment of listRoleAssignments(db, { roleId: SCOUT_WATCHER_ROLE_ID, missionId: record.id, includeStanding: false })) {
      this.end(db, assignment);
    }
  }

  /** Look at every watcher whose interval has passed, one after another. */
  sweep(): Promise<void> {
    this.sweeping ??= this.runSweep().catch((error) => this.deps.warn?.("[openscout-runtime] watcher sweep failed", error))
      .finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    const db = this.deps.openDb();
    if (!db) return;
    const assignments = listRoleAssignments(db, { roleId: SCOUT_WATCHER_ROLE_ID, activeOnly: true, limit: 500 });
    const states = readWatchStates(db, assignments.map((assignment) => assignment.id));
    for (const assignment of assignments) {
      if (this.stopped) return;
      const state = states.get(assignment.id) ?? emptyWatchState();
      if (state.outbox.length) await this.flush(assignment.id);
      const binding = watchBindingOf(assignment);
      if (!binding) continue;
      const ended = assignment.scope.kind === "mission" && this.missionEnded(assignment.scope.missionId);
      if (!ended && state.lastCheckedAt !== null && this.deps.now() < state.lastCheckedAt + binding.everyMs) continue;
      try {
        await this.look(assignment.id, "cadence");
      } catch (error) {
        this.deps.warn?.(`[openscout-runtime] watcher ${assignment.id} could not look`, error);
      }
    }
  }

  look(assignmentId: ScoutId, reason: WatchLookReason): Promise<RolePassEnsureResult> {
    const current = this.looking.get(assignmentId);
    // A manual run waits for the look in progress, then looks again.
    if (current) return reason === "cadence" ? current : current.catch(() => undefined).then(() => this.look(assignmentId, reason));
    const look = this.runLook(assignmentId, reason).finally(() => {
      if (this.looking.get(assignmentId) === look) this.looking.delete(assignmentId);
    });
    this.looking.set(assignmentId, look);
    return look;
  }

  private async runLook(assignmentId: ScoutId, reason: WatchLookReason): Promise<RolePassEnsureResult> {
    const db = this.deps.openDb();
    if (!db) throw new Error("roles store not open");
    const assignment = getRoleAssignment(db, assignmentId);
    const binding = assignment ? watchBindingOf(assignment) : null;
    if (!assignment?.active || !binding) throw new RolePassError(404, `No active watcher ${assignmentId}.`);
    if (assignment.scope.kind === "mission" && this.missionEnded(assignment.scope.missionId)) {
      this.end(db, assignment);
      return { flightId: null, started: false, behind: false };
    }
    const running = this.runningPass(assignmentId);
    if (running) return { flightId: running, started: false, behind: true };

    const state = this.settleLost(db, assignment);
    const now = this.deps.now();
    const observation = await observeWatch({
      binding, scope: assignment.scope, prior: state.stamp, priorDigest: state.digest, sources: this.deps.sources, now,
    });
    // Reading git takes time. The watcher may have been stopped meanwhile.
    if (!getRoleAssignment(db, assignmentId)?.active) return { flightId: null, started: false, behind: false };

    const held = state.failures?.digest === observation.digest && state.failures.count >= FAILURES_MAX;
    if (reason !== "manual" && (!observation.changed || held)) {
      writeWatchState(db, assignmentId, {
        ...state,
        // Commits outside the watched paths move the stamp along, so they are never read twice.
        stamp: held ? state.stamp : observation.stamp,
        lastCheckedAt: now,
        lastOutcome: held ? "failed" : state.stamp ? "unchanged" : "baseline",
        quietChecks: state.quietChecks + (held || !state.stamp ? 0 : 1),
      }, now);
      return { flightId: null, started: false, behind: held };
    }
    return this.startPass(db, assignment, binding, state, observation, reason);
  }

  private async startPass(
    db: ControlPlaneSqliteDatabase,
    assignment: ScoutRoleAssignment,
    binding: WatchBinding,
    state: WatchState,
    observation: WatchObservation,
    reason: WatchLookReason,
  ): Promise<RolePassEnsureResult> {
    const now = this.deps.now();
    const passId = `watch-${assignment.id}-${now}`;
    const prepared: WatchState = { ...state, lastCheckedAt: now, lastPassAt: now };
    try {
      const mission = assignment.scope.kind === "mission" ? this.deps.sources.record(assignment.scope.missionId) : undefined;
      const { brief, facts } = buildWatchPacket({
        assignment, binding, observation, state,
        ...(mission ? { missionTitle: mission.title } : {}),
        instructions: await readWatchInstructions(binding.projectRoot, binding.instructions),
        sessions: await this.deps.sessions(observation.scope).catch(() => []),
        patches: await this.patches(binding, observation),
      });
      if (this.stopped || !getRoleAssignment(db, assignment.id)?.active) {
        return { flightId: null, started: false, behind: false };
      }
      if (assignment.scope.kind === "mission" && this.missionEnded(assignment.scope.missionId)) {
        this.end(db, assignment);
        return { flightId: null, started: false, behind: false };
      }
      // Saved before the ask is sent: whatever happens next, the answer can be matched to what it was shown.
      writeWatchState(db, assignment.id, {
        ...prepared,
        pending: { passId, startedAt: now, stamp: observation.stamp, digest: observation.digest, baseline: observation.baseline, facts },
      }, now);
      const flight = await this.send(assignment, binding, state, { passId, brief, reason });
      if (flight.targetSessionId && getRoleAssignment(db, assignment.id)?.active) {
        const latest = readWatchState(db, assignment.id);
        if (latest.pending?.passId === passId) {
          writeWatchState(db, assignment.id, { ...latest, sessionId: flight.targetSessionId }, this.deps.now());
        }
      }
      return { flightId: flight.id, started: true, behind: true };
    } catch (error) {
      if (getRoleAssignment(db, assignment.id)?.active) {
        writeWatchState(db, assignment.id, failed({ ...readWatchState(db, assignment.id), ...prepared }, observation.digest), this.deps.now());
      }
      throw error;
    }
  }

  /** Resume the last session for a warm setup when it is still there, and otherwise start fresh. */
  private async send(
    assignment: ScoutRoleAssignment,
    binding: WatchBinding,
    state: WatchState,
    pass: { passId: string; brief: string; reason: string },
  ): Promise<{ id: string; targetSessionId?: string }> {
    const ask = async (resumeSessionId?: string) => {
      const response = await this.deps.deliver(watchDeliverRequest({
        assignment, binding, nodeId: this.deps.nodeId, ...pass, ...(resumeSessionId ? { resumeSessionId } : {}),
      }));
      if (response.kind !== "delivery" || !response.flight) throw new Error(`watcher look for ${assignment.id} was not accepted (${response.kind})`);
      return { id: response.flight.id, ...(response.targetSessionId ? { targetSessionId: response.targetSessionId } : {}) };
    };
    if (binding.session === "warm" && state.sessionId && this.endpointsFor(state.sessionId).length) {
      try {
        return await ask(state.sessionId);
      } catch (error) {
        this.deps.warn?.(`[openscout-runtime] watcher ${assignment.id} could not resume its last session; starting a fresh one`, error);
      }
    }
    return ask();
  }

  private async patches(binding: WatchBinding, observation: WatchObservation): Promise<Array<{ lane: string; patch: string }>> {
    const out: Array<{ lane: string; patch: string }> = [];
    if (!observation.lanes.length) return out;
    const prefix = (await readWatchLanes(binding.projectRoot).catch(() => null))?.prefix ?? "";
    let left = PATCH_CHARS_MAX;
    for (const lane of observation.lanes) {
      const patch = left > 0 ? await readLanePatch(lane, binding.paths, prefix, left) : null;
      if (!patch) continue;
      out.push({ lane: lane.name, patch });
      left -= patch.length;
    }
    return out;
  }

  /** A pass flight ended. Returns a line for the log, or null when it is not a watcher's pass. */
  applyTerminalFlight(db: ControlPlaneSqliteDatabase, assignmentId: ScoutId, flight: FlightRecord, invocation: InvocationRequest): string | null {
    const assignment = getRoleAssignment(db, assignmentId);
    if (assignment?.roleId !== SCOUT_WATCHER_ROLE_ID) return null;
    const state = readWatchState(db, assignmentId);
    const { pending } = state;
    if (!pending || pending.passId !== invocation.metadata?.rolePassId) return `watcher pass ${flight.id} was already settled`;
    const now = this.deps.now();
    if (!assignment.active) {
      writeWatchState(db, assignmentId, { ...state, pending: null }, now);
      return `watcher pass ${flight.id} ended after its watcher stopped`;
    }
    const answer = flight.state === "completed" ? parseWatchAnswer(flight.output ?? flight.summary) : null;
    const settled = answer && settleWatchAnswer(state, pending, answer);
    if (!settled) {
      writeWatchState(db, assignmentId, failed(state, pending.digest), now);
      return `watcher pass ${flight.id} left the slot alone: ${flight.state === "completed" ? answer ? "no point cites a fact it was shown" : "the answer carried no outcome block" : `pass ${flight.state}`}`;
    }
    const outbox = [...settled.state.outbox, ...this.messages(assignment, settled.tell, pending.passId)];
    writeWatchState(db, assignmentId, { ...settled.state, outbox }, now);
    this.writeSlot(db, assignment, settled.state, pending.stamp.at, now);
    if (outbox.length) void this.flush(assignmentId);
    return `watcher pass ${flight.id}: ${settled.state.lastOutcome}, ${settled.tell.length} to tell`;
  }

  /** What each watcher last did, for the slot read. */
  statuses(assignments: readonly ScoutRoleAssignment[]): Map<ScoutId, WatchStatus> {
    const db = this.deps.openDb();
    if (!db) return new Map();
    const states = readWatchStates(db, assignments.map((assignment) => assignment.id));
    return new Map(assignments.flatMap((assignment) => {
      const binding = watchBindingOf(assignment);
      if (!binding) return [];
      const state = states.get(assignment.id) ?? emptyWatchState();
      const held = (state.failures?.count ?? 0) >= FAILURES_MAX;
      return [[assignment.id, {
        assignmentId: assignment.id,
        lastCheckedAt: state.lastCheckedAt,
        nextCheckAt: state.lastCheckedAt === null ? this.deps.now() : state.lastCheckedAt + binding.everyMs,
        lastPassAt: state.lastPassAt,
        lastOutcome: state.lastOutcome,
        quietChecks: state.quietChecks,
        openPoints: state.openPoints.map(({ key, kind, text, since }) => ({ key, kind, text, since })),
        clues: state.clues,
        ...(held ? { held: `${FAILURES_MAX} looks at the same change gave no usable answer. Run: scout role run ${assignment.id}` } : {}),
      }] as const];
    }));
  }

  private missionEnded(missionId: ScoutId): boolean {
    const record = this.deps.sources.record(missionId);
    return record?.kind === "work_item" && (record.state === "done" || record.state === "cancelled");
  }

  private end(db: ControlPlaneSqliteDatabase, assignment: ScoutRoleAssignment): void {
    revokeRole(db, { assignmentId: assignment.id, revokedById: ROLE_PASS_REQUESTER_ID, revokedAt: this.deps.now() });
  }

  private runningPass(assignmentId: ScoutId): string | null {
    const latest = this.deps.latestPass(assignmentId);
    return latest && !TERMINAL_FLIGHTS.has(latest.flight.state) ? latest.flight.id : null;
  }

  /** A pass that ended while the runtime was down is settled now; one that never started is forgotten. */
  private settleLost(db: ControlPlaneSqliteDatabase, assignment: ScoutRoleAssignment): WatchState {
    const state = readWatchState(db, assignment.id);
    if (!state.pending) return state;
    const latest = this.deps.latestPass(assignment.id);
    if (latest?.invocation.metadata?.rolePassId === state.pending.passId) {
      this.applyTerminalFlight(db, assignment.id, latest.flight, latest.invocation);
    } else {
      writeWatchState(db, assignment.id, { ...state, pending: null }, this.deps.now());
    }
    return readWatchState(db, assignment.id);
  }

  private writeSlot(db: ControlPlaneSqliteDatabase, assignment: ScoutRoleAssignment, state: WatchState, seenAt: number, now: number): void {
    const sentences = watchSlotSentences(state.openPoints);
    const slot = readRoleSlot(db, assignment.id);
    if (JSON.stringify(slot?.sentences ?? []) === JSON.stringify(sentences)) return;
    this.deps.publishWritten(writeRoleSlot(db, {
      assignmentId: assignment.id,
      actorId: assignment.agentId,
      expectedVersion: slot?.version ?? 0,
      stamp: Object.fromEntries(sentences.flatMap((sentence) => sentence.cites).map((cite) => [cite, seenAt])),
      sentences,
    }, now));
  }

  private endpointsFor(agentId: ScoutId): AgentEndpoint[] {
    return [...this.deps.sources.endpoints()].filter((endpoint) => endpoint.agentId === agentId && endpoint.state !== "offline");
  }

  /** Whoever owns the work hears a bend: the card's owner while it is open, then the mission's, then the operator. */
  private recipient(assignment: ScoutRoleAssignment, point: WatchPoint): WatchOutboxMessage["to"] {
    const cards = [point.workId, assignment.scope.kind === "mission" ? assignment.scope.missionId : undefined];
    for (const id of cards) {
      const record = id ? this.deps.sources.record(id) : undefined;
      if (record?.kind !== "work_item" || record.state === "done" || record.state === "cancelled") continue;
      const owner = [record.ownerId, record.nextMoveOwnerId].find((actor) => actor && actor !== this.deps.operatorActorId && this.endpointsFor(actor).length);
      if (owner) return { kind: "agent", agentId: owner };
    }
    return { kind: "operator" };
  }

  private messages(assignment: ScoutRoleAssignment, points: readonly WatchPoint[], passId: string): WatchOutboxMessage[] {
    const binding = watchBindingOf(assignment)!;
    const mission = assignment.scope.kind === "mission" ? this.deps.sources.record(assignment.scope.missionId) : undefined;
    const subject = mission?.title ?? binding.projectRoot.split("/").at(-1) ?? "this project";
    const byRecipient = new Map<string, { to: WatchOutboxMessage["to"]; points: WatchPoint[] }>();
    for (const point of points.filter((entry) => entry.kind === "bend")) {
      const to = this.recipient(assignment, point);
      const key = to.kind === "agent" ? to.agentId : "";
      byRecipient.set(key, { to, points: [...(byRecipient.get(key)?.points ?? []), point] });
    }
    return [
      ...[...byRecipient.values()].map((entry) => ({ to: entry.to, body: watchFindingMessage(entry.points, subject) })),
      ...points.filter((entry) => entry.kind === "steer").map((point) => ({ to: { kind: "operator" as const }, body: watchSteerMessage(point, subject) })),
    ].map((message, index) => ({ ...message, requestId: `${passId}-tell-${index}`, attempts: 0 }));
  }

  private async flush(assignmentId: ScoutId): Promise<void> {
    const db = this.deps.openDb();
    if (!db || this.flushing.has(assignmentId)) return;
    this.flushing.add(assignmentId);
    try {
      for (const message of readWatchState(db, assignmentId).outbox) {
        const sent = await this.deps.deliver(this.tellRequest(message)).then((response) => response.kind === "delivery", (error) => {
          this.deps.warn?.(`[openscout-runtime] watcher ${assignmentId} could not deliver a point`, error);
          return false;
        });
        const state = readWatchState(db, assignmentId);
        writeWatchState(db, assignmentId, {
          ...state,
          outbox: state.outbox.flatMap((entry) => entry.requestId !== message.requestId ? [entry]
            : sent || entry.attempts + 1 >= DELIVERY_ATTEMPTS_MAX ? [] : [{ ...entry, attempts: entry.attempts + 1 }]),
        }, this.deps.now());
      }
    } finally {
      this.flushing.delete(assignmentId);
    }
  }

  private tellRequest(message: WatchOutboxMessage): ScoutDeliverRequest {
    const operator = message.to.kind === "operator";
    return {
      requestId: message.requestId,
      requesterId: ROLE_PASS_REQUESTER_ID,
      requesterNodeId: this.deps.nodeId,
      targetAgentId: message.to.kind === "agent" ? message.to.agentId : this.deps.operatorActorId,
      body: message.body,
      intent: "tell",
      messageMetadata: { source: "watcher" },
      ...(operator
        ? { operatorSignal: { kind: "notify", blocking: false, replyExpectation: "none", notificationPolicy: { requested: false, priority: "normal" } } }
        : { ensureAwake: false }),
    };
  }
}

function failed(state: WatchState, digest: string): WatchState {
  const count = state.failures?.digest === digest ? state.failures.count + 1 : 1;
  return { ...state, pending: null, lastOutcome: "failed", failures: { digest, count } };
}

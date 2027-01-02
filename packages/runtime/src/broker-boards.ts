/**
 * Boards: lifecycles as columns, work items as cards, read from the runtime's
 * own records.
 *
 * Placement comes from the work lifecycle service, so a card sits where
 * `/v1/work/board` puts it and in the same order. Content comes from the live
 * registry: the work item, its parent, the actors named on it, its latest
 * ledger event and its newest flights. Nothing here writes.
 */
import {
  DEFAULT_BOARD_ID,
  computeWorkCardSwarmView,
  flightSessionTrace,
  isWorkItemTerminalState,
  workCardReadiness,
  workPlacementOf,
  workSwarmRootOf,
  type BoardFilter,
  workClaimOf,
  workClaimStatus,
  workSwarmNodeOf,
  type BoardCard,
  type BoardCardFlight,
  type BoardCardSource,
  type BoardListResponse,
  type BoardRead,
  type BoardReadQuery,
  type CollaborationEvent,
  type CollaborationRecord,
  type FlightRecord,
  type InvocationRequest,
  type WorkItemRecord,
  type WorkLifecycleSummary,
} from "@openscout/protocol";
import { isCollaborationDormant } from "./registry.js";

import { swarmBackEdgesFor } from "./broker-board-swarm.js";
import { invocationWorkId, isFailedWork } from "./broker-failed-work.js";
import type { WorkBoard } from "./broker-work-lifecycles.js";

type NamedActor = { displayName?: string };

/** The parts of the registry a board read uses. */
export interface BoardRegistryView {
  actors: Readonly<Record<string, NamedActor>>;
  agents: Readonly<Record<string, NamedActor>>;
  collaborationRecords: Readonly<Record<string, CollaborationRecord>>;
  invocations: Readonly<Record<string, InvocationRequest>>;
  flights: Readonly<Record<string, FlightRecord>>;
  /** Where each agent runs. An agent's preferred endpoint names its harness. */
  endpoints?: Readonly<Record<string, AgentEndpointView>>;
}

type AgentEndpointView = { agentId: string; harness: string; preferred?: boolean };

export interface BrokerBoardServiceOptions {
  work: {
    lifecycles(): WorkLifecycleSummary[];
    board(query: BoardReadQuery & { lifecycleId?: string }, matches?: (record: WorkItemRecord, station: string) => boolean): WorkBoard;
  };
  defaultLifecycleId: string;
  registry(): Readonly<BoardRegistryView>;
  /** The newest ledger event of each named record. */
  latestEvents(recordIds: ReadonlySet<string>): Map<string, CollaborationEvent>;
  /** Batch durable lookup for cold parent/prerequisite context referenced by placed board cards. */
  durableWorkItems?: (workIds: readonly string[]) => WorkItemRecord[];
  /** The clock a lease is judged against. Defaults to `Date.now`. */
  now?: () => number;
}

const ENDED_FLIGHT_STATES = new Set(["completed", "failed", "cancelled"]);

/** Plain boolean wrapper so calling `isFailedWork` on a `WorkItemRecord` does not narrow the else-branch to `never`. */
function isFailedWorkItem(record: WorkItemRecord): boolean {
  return isFailedWork(record);
}

export class BrokerBoardService {
  constructor(private readonly options: BrokerBoardServiceOptions) {}

  readonly list = (): BoardListResponse => ({
    boards: this.options.work.lifecycles().map(({ lifecycle }) => ({
      id: lifecycle.id,
      name: lifecycle.name,
      version: lifecycle.version,
      isDefault: lifecycle.id === this.options.defaultLifecycleId,
    })),
  });

  /** One board. `default` names the default lifecycle unless a lifecycle has that id. An unknown id is a 404. */
  readonly read = (boardId: string, query: BoardReadQuery = {}): BoardRead => {
    const id = boardId.trim();
    const lifecycleId = id === DEFAULT_BOARD_ID && !this.options.work.lifecycles().some((s) => s.lifecycle.id === id)
      ? this.options.defaultLifecycleId
      : id;
    const registry = this.options.registry();
    const now = (this.options.now ?? Date.now)();
    const getBackEdges = swarmBackEdgesFor(registry.collaborationRecords);
    const flights = flightsByWork(null, registry);
    const filterCounts = { blocked: 0, ready: 0, claimed: 0 };
    const matches = new Map<string, BoardFilter[]>();
    const resolvedRecords = new Map<string, WorkItemRecord>();
    const placed = this.options.work.board({ ...query, lifecycleId }, (record, station) => {
      if (record.kind !== "work_item") return false;
      resolvedRecords.set(record.id, record);
      const filters: BoardFilter[] = [];
      if (!isWorkItemTerminalState(record.state)) {
        // Legacy failed asks stored in `waiting` belong to history/retry logs,
        // never to an active board or its `blocked` count.
        if (isFailedWorkItem(record)) return false;

        const node = workSwarmNodeOf(record);
        const { readiness, unmetNeeds } = workCardReadiness(record, registry.collaborationRecords, now,
          node ? getBackEdges(node.rootWorkId) : undefined);
        const flight = activeFlight(flights.get(record.id) ?? []);
        const placement = workPlacementOf(record);
        const review = placement?.station === station && placement.reviewPending;
        const held = workClaimStatus(workClaimOf(record), now) === "active";
        const activeSwarmWait = unmetNeeds.length > 0
          && hasActiveSwarmPrerequisite(unmetNeeds, registry.collaborationRecords, flights, now);

        // Runtime lifecycle owns active/historical boundaries; the board
        // reflects live runtime state directly without observer-side age cutoffs.
        const isActiveWait = flight?.state === "waiting"
          || record.state === "waiting"
          || Boolean(record.waitingOn)
          || activeSwarmWait;

        if (held) filters.push("claimed");
        if (isActiveWait) {
          filters.push("blocked");
        } else if (station === "ready" && record.state === "open" && readiness === "ready"
          && !held && !flight && !review && !workSwarmRootOf(record)) {
          filters.push("ready");
        }
      }
      for (const filter of filters) filterCounts[filter]++;
      matches.set(record.id, filters);
      return !query.filter || filters.includes(query.filter);
    });
    const read = joinBoard(
      placed,
      registry,
      this.options.latestEvents,
      now,
      flights,
      resolvedRecords,
      this.options.durableWorkItems,
    );
    for (const card of read.cards) card.filters = matches.get(card.workId);
    return { ...read, filterCounts, ...(query.filter && { filter: query.filter }) };
  };
}

/**
 * Join placements with card content. A placement whose work item cannot be
 * read is left out: a card is never drawn without its title. Any other field
 * the registry cannot fill (an actor's name, a parent's title) is null.
 */
export function joinBoard(
  placed: WorkBoard,
  registry: Readonly<BoardRegistryView>,
  latestEvents: (recordIds: ReadonlySet<string>) => Map<string, CollaborationEvent>,
  now: number = Date.now(),
  workFlightsById?: Map<string, FlightRecord[]>,
  resolvedRecords?: ReadonlyMap<string, WorkItemRecord>,
  durableWorkItems?: (workIds: readonly string[]) => WorkItemRecord[],
): BoardRead {
  const { lifecycle, hash } = placed.lifecycle;
  const records = new Map<string, WorkItemRecord>();
  for (const item of placed.items) {
    const record = registry.collaborationRecords[item.workId] ?? resolvedRecords?.get(item.workId);
    if (record?.kind === "work_item") records.set(item.workId, record);
  }
  const hasColdRecords = Array.from(records.keys()).some(id => !registry.collaborationRecords[id]);
  let allRecords: Readonly<Record<string, CollaborationRecord>> = registry.collaborationRecords;
  if (hasColdRecords || durableWorkItems) {
    const merged: Record<string, CollaborationRecord> = Object.assign(Object.create(null), registry.collaborationRecords);
    for (const [id, record] of records) merged[id] = record;
    if (durableWorkItems) {
      const missingDeps = new Set<string>();
      for (const record of records.values()) {
        if (record.parentId && !merged[record.parentId]) missingDeps.add(record.parentId);
        const node = workSwarmNodeOf(record);
        if (node) {
          if (node.rootWorkId && !merged[node.rootWorkId]) missingDeps.add(node.rootWorkId);
          for (const depId of node.needs) if (depId && !merged[depId]) missingDeps.add(depId);
        }
      }
      if (missingDeps.size > 0) {
        for (const dep of durableWorkItems([...missingDeps])) {
          if (dep.id && !merged[dep.id]) merged[dep.id] = dep;
        }
      }
      // Also batch-load any cold swarm sibling tasks referenced by loaded swarm roots so
      // lane-head commits and feedback-cycle detection see the complete swarm graph.
      const missingSiblings = new Set<string>();
      for (const record of Object.values(merged)) {
        const root = workSwarmRootOf(record);
        if (!root) continue;
        for (const taskId of root.taskWorkIds) {
          if (taskId && !merged[taskId]) missingSiblings.add(taskId);
        }
      }
      if (missingSiblings.size > 0) {
        for (const sibling of durableWorkItems([...missingSiblings])) {
          if (sibling.id && !merged[sibling.id]) merged[sibling.id] = sibling;
        }
      }
    }
    allRecords = merged;
  }
  const ids = new Set(records.keys());
  const events = latestEvents(ids);
  const flights = workFlightsById ?? flightsByWork(ids, registry);
  const harnessOf = agentHarnesses(registry.endpoints);
  const harness = (actorId: string | undefined | null): string | null => (actorId ? harnessOf.get(actorId) ?? null : null);
  const name = (actorId: string | undefined): string | null => {
    if (!actorId) return null;
    return registry.actors[actorId]?.displayName?.trim() || registry.agents[actorId]?.displayName?.trim() || null;
  };
  const getBackEdges = swarmBackEdgesFor(allRecords);

  const cards = placed.items.flatMap((item): BoardCard[] => {
    const record = records.get(item.workId);
    if (!record) return [];
    const parent = record.parentId ? allRecords[record.parentId] : undefined;
    const workFlights = flights.get(record.id) ?? [];
    const meaningful = lastMeaningful(record, events.get(record.id), newestFlight(workFlights));
    const swarmNode = workSwarmNodeOf(record);
    const swarm = computeWorkCardSwarmView(
      record,
      allRecords,
      now,
      swarmNode ? getBackEdges(swarmNode.rootWorkId) : undefined,
    );
    return [{
      workId: record.id,
      column: item.station,
      revision: item.revision,
      reviewPending: item.reviewPending,
      next: item.next,
      title: record.title,
      summary: record.summary ?? null,
      state: record.state,
      ...(record.waitingOn && { waitingOn: record.waitingOn.label }),
      acceptanceState: record.acceptanceState,
      priority: record.priority ?? null,
      ownerId: record.ownerId ?? null,
      ownerName: name(record.ownerId),
      ownerHarness: harness(record.ownerId),
      nextMoveOwnerId: record.nextMoveOwnerId ?? null,
      nextMoveOwnerName: name(record.nextMoveOwnerId),
      conversationId: record.conversationId ?? null,
      parentId: record.parentId ?? null,
      parentTitle: parent?.title ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastMeaningfulAt: meaningful.at,
      lastMeaningfulSummary: meaningful.summary,
      source: cardSource(record),
      activeFlight: activeFlight(workFlights),
      claim: cardClaim(record, name, harness, now),
      ...(swarm ? { swarm } : {}),
    }];
  });

  return {
    board: { id: lifecycle.id, name: lifecycle.name, version: lifecycle.version, hash, description: lifecycle.description ?? null },
    columns: lifecycle.stations.map((s) => ({ id: s.id, name: s.name, state: s.state, purpose: s.purpose ?? null })),
    transitions: lifecycle.transitions.map((t) => ({ from: t.from, to: t.to, name: t.name ?? null })),
    cards,
    ...(placed.page && { page: placed.page }),
  };
}

/** Each named work item's flights, through the invocations that carry its id. One pass over each map. */
function flightsByWork(ids: ReadonlySet<string> | null, registry: Readonly<BoardRegistryView>): Map<string, FlightRecord[]> {
  const byWork = new Map<string, FlightRecord[]>();
  if (ids?.size === 0) return byWork;
  const workOfInvocation = new Map<string, string>();
  for (const invocation of Object.values(registry.invocations)) {
    const workId = invocationWorkId(invocation);
    if (workId && (!ids || ids.has(workId))) workOfInvocation.set(invocation.id, workId);
  }
  for (const flight of Object.values(registry.flights)) {
    const workId = workOfInvocation.get(flight.invocationId);
    if (!workId) continue;
    const list = byWork.get(workId);
    if (list) list.push(flight); else byWork.set(workId, [flight]);
  }
  return byWork;
}

function flightAt(flight: FlightRecord): number {
  return flight.completedAt ?? flight.startedAt ?? 0;
}

function newestFlight(flights: FlightRecord[]): FlightRecord | undefined {
  let newest: FlightRecord | undefined;
  for (const flight of flights) if (!newest || flightAt(flight) > flightAt(newest)) newest = flight;
  return newest;
}

/** True when at least one unmet prerequisite (transitively) is still live in the runtime. */
function hasActiveSwarmPrerequisite(
  unmetNeeds: readonly string[],
  records: Readonly<Record<string, CollaborationRecord>>,
  flightsByWorkId: ReadonlyMap<string, FlightRecord[]>,
  now: number,
  visited = new Set<string>(),
): boolean {
  for (const depId of unmetNeeds) {
    if (visited.has(depId)) continue;
    visited.add(depId);
    const dep = records[depId];
    if (
      !dep
      || dep.kind !== "work_item"
      || isWorkItemTerminalState(dep.state)
      || isFailedWorkItem(dep)
      || isCollaborationDormant(dep)
    ) continue;
    if (activeFlight(flightsByWorkId.get(dep.id) ?? [])) return true;
    if (workClaimStatus(workClaimOf(dep), now) === "active") return true;
    return true;
  }
  return false;
}

/** The newest flight that has not ended. */
function activeFlight(flights: FlightRecord[]): BoardCardFlight | null {
  let active: FlightRecord | undefined;
  for (const flight of flights) {
    if (ENDED_FLIGHT_STATES.has(flight.state)) continue;
    if (!active || (flight.startedAt ?? 0) > (active.startedAt ?? 0)) active = flight;
  }
  if (!active) return null;
  const session = flightSessionTrace(active).at(-1);
  return {
    id: active.id,
    state: active.state,
    harness: session?.harness ?? null,
    sessionId: session?.sessionId ?? active.sessionId ?? null,
    startedAt: active.startedAt ?? null,
  };
}

/** The newest of the latest event, the latest flight and the record's own update. */
function lastMeaningful(
  record: WorkItemRecord,
  event: CollaborationEvent | undefined,
  flight: FlightRecord | undefined,
): { at: number; summary: string | null } {
  const candidates: Array<{ at: number; summary: string | null }> = [
    { at: record.updatedAt, summary: record.progress?.summary ?? record.summary ?? record.title },
  ];
  if (flight && flightAt(flight) > 0) candidates.push({ at: flightAt(flight), summary: flight.summary ?? null });
  if (event) candidates.push({ at: event.at, summary: event.summary ?? null });
  // Later candidates win a tie: an event says more than the update it caused.
  return candidates.reduce((best, next) => (next.at >= best.at ? next : best));
}

/** Each agent's harness, from its preferred endpoint or else its first. */
function agentHarnesses(endpoints: BoardRegistryView["endpoints"]): Map<string, string> {
  const byAgent = new Map<string, string>();
  for (const endpoint of Object.values(endpoints ?? {})) {
    if (!endpoint.harness) continue;
    if (endpoint.preferred || !byAgent.has(endpoint.agentId)) byAgent.set(endpoint.agentId, endpoint.harness);
  }
  return byAgent;
}

function cardClaim(
  record: WorkItemRecord,
  name: (actorId: string) => string | null,
  harness: (actorId: string) => string | null,
  now: number,
): BoardCard["claim"] {
  const claim = workClaimOf(record);
  if (!claim) return null;
  return {
    claimantId: claim.claimantId,
    claimantName: name(claim.claimantId),
    claimantHarness: harness(claim.claimantId),
    leaseGeneration: claim.leaseGeneration,
    leaseExpiresAt: claim.leaseExpiresAt,
    status: workClaimStatus(claim, now) === "active" ? "active" : "expired",
  };
}

function cardSource(record: WorkItemRecord): BoardCardSource | null {
  const source = record.externalContext?.source;
  if (!source || typeof source.adapterId !== "string" || typeof source.instanceId !== "string"
    || typeof source.workItemId !== "string") return null;
  return {
    adapterId: source.adapterId,
    instanceId: source.instanceId,
    workItemId: source.workItemId,
    url: typeof source.url === "string" && source.url ? source.url : null,
  };
}

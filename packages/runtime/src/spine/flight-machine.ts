/**
 * Single declarative flight lifecycle state machine and monotonic generation /
 * supersession ordering engine for Scout Spine.
 *
 * Centralizes every flight state classification, legal state transition,
 * versioned supersession guard, and authoritative candidate comparator in one
 * zero-I/O pure module so daemon, CLI, and tests share identical semantics.
 */
import type { FlightState } from "@openscout/protocol";

export const CANONICAL_FLIGHT_STATES = [
  "queued",
  "waking",
  "running",
  "waiting",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
] as const;

export type CanonicalFlightState = (typeof CANONICAL_FLIGHT_STATES)[number];

export const TERMINAL_FLIGHT_STATES: ReadonlySet<CanonicalFlightState> = new Set<CanonicalFlightState>([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);

export const ACTIVE_FLIGHT_STATES: ReadonlySet<CanonicalFlightState> = new Set<CanonicalFlightState>([
  "queued",
  "waking",
  "running",
  "waiting",
  "waiting_permission",
]);

export const ACKNOWLEDGED_FLIGHT_STATES: ReadonlySet<CanonicalFlightState> = new Set<CanonicalFlightState>([
  "waking",
  "running",
  "waiting",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);

const CANONICAL_FLIGHT_STATE_SET: ReadonlySet<string> = new Set<string>(CANONICAL_FLIGHT_STATES);

/**
 * Declarative legal transition table for same-generation flight state updates.
 *
 * Terminal states have an empty outgoing transition set (immutable within a
 * generation). Active states allow forward progression, waiting/permission
 * pauses, idempotent self-updates, and terminal settlement, never rewinding to
 * `queued` or `waking` once execution has started.
 */
export const FLIGHT_TRANSITION_TABLE: Readonly<Record<CanonicalFlightState, ReadonlySet<CanonicalFlightState>>> = {
  queued: new Set<CanonicalFlightState>([
    "queued",
    "waking",
    "running",
    "waiting",
    "waiting_permission",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  waking: new Set<CanonicalFlightState>([
    "waking",
    "running",
    "waiting",
    "waiting_permission",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  running: new Set<CanonicalFlightState>([
    "running",
    "waiting",
    "waiting_permission",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  waiting: new Set<CanonicalFlightState>([
    "waiting",
    "running",
    "waiting_permission",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  waiting_permission: new Set<CanonicalFlightState>([
    "waiting_permission",
    "running",
    "waiting",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
  ]),
  completed: new Set<CanonicalFlightState>(),
  failed: new Set<CanonicalFlightState>(),
  cancelled: new Set<CanonicalFlightState>(),
  timed_out: new Set<CanonicalFlightState>(),
};

export class FlightTransitionError extends Error {
  readonly fromState: CanonicalFlightState;
  readonly toState: CanonicalFlightState;
  readonly fromGeneration: number;
  readonly toGeneration: number;

  constructor(
    fromState: CanonicalFlightState,
    toState: CanonicalFlightState,
    fromGeneration: number,
    toGeneration: number,
    reason: string,
  ) {
    super(
      `Illegal flight transition ${fromState}@gen${fromGeneration} -> ${toState}@gen${toGeneration}: ${reason}`,
    );
    this.name = "FlightTransitionError";
    this.fromState = fromState;
    this.toState = toState;
    this.fromGeneration = fromGeneration;
    this.toGeneration = toGeneration;
  }
}

export function isCanonicalFlightState(value: unknown): value is CanonicalFlightState {
  return typeof value === "string" && CANONICAL_FLIGHT_STATE_SET.has(value);
}

/**
 * Normalize raw/legacy flight state strings into canonical states when possible.
 * Returns `null` for unknown states so callers can fail closed.
 */
export function normalizeFlightState(value: unknown): CanonicalFlightState | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (CANONICAL_FLIGHT_STATE_SET.has(trimmed)) {
    return trimmed as CanonicalFlightState;
  }
  if (trimmed === "working" || trimmed === "in_progress") return "running";
  if (trimmed === "canceled") return "cancelled";
  if (trimmed === "error") return "failed";
  return null;
}

/** Project any canonical runtime flight state down to the `@openscout/protocol` `FlightState` union. */
export function toProtocolFlightState(state: CanonicalFlightState): FlightState {
  if (state === "waiting_permission") return "waiting";
  if (state === "timed_out") return "failed";
  return state;
}

export function isTerminalFlightState(state: CanonicalFlightState): boolean {
  return TERMINAL_FLIGHT_STATES.has(state);
}

export function isActiveFlightState(state: CanonicalFlightState): boolean {
  return ACTIVE_FLIGHT_STATES.has(state);
}

export function isAcknowledgedFlightState(state: CanonicalFlightState): boolean {
  return ACKNOWLEDGED_FLIGHT_STATES.has(state);
}

export interface FlightTransitionCheckOptions {
  readonly fromGeneration?: number;
  readonly toGeneration?: number;
  /** Allow an idempotent terminal re-delivery (same terminal state at same generation). */
  readonly allowIdempotentTerminal?: boolean;
}

/**
 * Check whether moving from `fromState` (at `fromGeneration`) to `toState`
 * (at `toGeneration`) is legal under the declarative transition table and
 * monotonic generation rule.
 */
export function canTransitionFlightState(
  fromState: CanonicalFlightState,
  toState: CanonicalFlightState,
  options: FlightTransitionCheckOptions = {},
): boolean {
  const fromGen = options.fromGeneration ?? 1;
  const toGen = options.toGeneration ?? fromGen;

  // Monotonic generation invariant: generation may never regress.
  if (toGen < fromGen) {
    return false;
  }

  // Strictly higher generation supersedes the prior generation cleanly.
  if (toGen > fromGen) {
    return true;
  }

  if (options.allowIdempotentTerminal && fromState === toState && TERMINAL_FLIGHT_STATES.has(fromState)) {
    return true;
  }

  return FLIGHT_TRANSITION_TABLE[fromState].has(toState);
}

export function assertValidFlightTransition(
  fromState: CanonicalFlightState,
  toState: CanonicalFlightState,
  options: FlightTransitionCheckOptions = {},
): void {
  const fromGen = options.fromGeneration ?? 1;
  const toGen = options.toGeneration ?? fromGen;
  if (!canTransitionFlightState(fromState, toState, options)) {
    const reason = toGen < fromGen
      ? "generation regression is forbidden"
      : TERMINAL_FLIGHT_STATES.has(fromState)
        ? `terminal state "${fromState}" is immutable within generation ${fromGen}`
        : `transition from "${fromState}" to "${toState}" is not permitted`;
    throw new FlightTransitionError(fromState, toState, fromGen, toGen, reason);
  }
}

export interface FlightCandidateSnapshot {
  readonly id: string;
  readonly invocationId?: string;
  readonly generation: number;
  readonly state: CanonicalFlightState;
  readonly supersededByFlightId?: string;
  readonly updatedAt?: number;
  readonly completedAt?: number;
}

export interface AwaitedSuccessorState {
  readonly flightId: string;
  readonly generation: number;
  readonly chainIds: ReadonlySet<string>;
}

/**
 * Monotonic waiter/reconciliation state tracking the highest observed
 * generation floor, versioned per-flight supersessions, and any uncommitted
 * explicit successor chain currently being awaited.
 */
export interface FlightMonotonicTracker {
  observedGenerationFloor: number;
  readonly supersededAtGeneration: Map<string, number>;
  trackedFlightId: string | null;
  trackedGeneration: number | null;
  trackedState: CanonicalFlightState | null;
  awaitedReplacement: AwaitedSuccessorState | null;
}

export function createFlightMonotonicTracker(initial?: {
  observedGenerationFloor?: number;
  trackedFlightId?: string | null;
  trackedGeneration?: number | null;
  trackedState?: CanonicalFlightState | null;
}): FlightMonotonicTracker {
  return {
    observedGenerationFloor: initial?.observedGenerationFloor ?? -Infinity,
    supersededAtGeneration: new Map<string, number>(),
    trackedFlightId: initial?.trackedFlightId ?? null,
    trackedGeneration: initial?.trackedGeneration ?? null,
    trackedState: initial?.trackedState ?? null,
    awaitedReplacement: null,
  };
}

/**
 * Advance the monotonic generation floor and clear any stale awaited successor
 * from a strictly older generation.
 */
export function advanceObservedGenerationFloor(
  tracker: FlightMonotonicTracker,
  generation: number,
): number {
  if (Number.isFinite(generation) && generation > tracker.observedGenerationFloor) {
    tracker.observedGenerationFloor = generation;
    if (tracker.awaitedReplacement && generation > tracker.awaitedReplacement.generation) {
      tracker.awaitedReplacement = null;
    }
  }
  return tracker.observedGenerationFloor;
}

/**
 * Record versioned supersession ONLY when `generation >= observedGenerationFloor`,
 * preventing a late below-floor supersession from poisoning a higher generation.
 */
export function recordFlightSupersession(
  tracker: FlightMonotonicTracker,
  flightId: string,
  generation: number,
): boolean {
  if (!Number.isFinite(generation) || generation < tracker.observedGenerationFloor) {
    return false;
  }
  const existing = tracker.supersededAtGeneration.get(flightId) ?? -Infinity;
  if (generation > existing) {
    tracker.supersededAtGeneration.set(flightId, generation);
  }
  return true;
}

export function isFlightSupersededAtGeneration(
  tracker: FlightMonotonicTracker,
  flightId: string,
  generation: number,
): boolean {
  const supersededGen = tracker.supersededAtGeneration.get(flightId);
  return supersededGen !== undefined && supersededGen >= generation;
}

/**
 * Walk ONLY the requested successor's forward `supersededByFlightId` chain at
 * `targetGeneration` with cycle protection, returning all visited chain IDs
 * (intermediate + endpoint) so retargeting updates on intermediate nodes wake
 * reconciliation without promoting unrelated chains.
 */
export function walkSameGenerationSuccessorChain(
  startFlightId: string,
  targetGeneration: number,
  candidatesById: ReadonlyMap<string, FlightCandidateSnapshot>,
): { readonly endpointId: string; readonly visitedIds: Set<string> } {
  const visitedIds = new Set<string>();
  let currentId = startFlightId;
  while (currentId && !visitedIds.has(currentId)) {
    visitedIds.add(currentId);
    const node = candidatesById.get(currentId);
    if (
      !node
      || node.generation !== targetGeneration
      || !node.supersededByFlightId
      || node.supersededByFlightId === currentId
    ) {
      break;
    }
    currentId = node.supersededByFlightId;
  }
  return { endpointId: currentId, visitedIds };
}

export interface CompareFlightCandidatesOptions {
  /** Equal-generation IDs belonging to the explicitly requested successor chain. */
  readonly preferredIds?: ReadonlySet<string>;
  /** Already-adopted flight ID preferred at equal generation unless superseded. */
  readonly trackedFlightId?: string | null;
}

function compareUtf8BytesDesc(left: string, right: string): number {
  return Buffer.compare(Buffer.from(right, "utf8"), Buffer.from(left, "utf8"));
}

/**
 * Deterministic total ordering for eligible flight candidates (returns < 0 if
 * `left` is strictly preferred over `right`):
 *  1. Strictly higher `generation` always wins.
 *  2. At equal generation, explicit successor chain (`preferredIds`) wins.
 *  3. At equal generation, already-adopted `trackedFlightId` beats unrelated flights.
 *  4. Terminal states beat active states (within the same preference tier).
 *  5. Latest `completedAt` / `updatedAt` timestamp wins.
 *  6. Deterministic UTF-8 byte-order DESC tie-break on `id` (matches SQLite).
 */
export function compareFlightCandidates(
  left: FlightCandidateSnapshot,
  right: FlightCandidateSnapshot,
  options: CompareFlightCandidatesOptions = {},
): number {
  if (left.generation !== right.generation) {
    return right.generation - left.generation;
  }

  const leftPreferred = options.preferredIds?.has(left.id) ? 1 : 0;
  const rightPreferred = options.preferredIds?.has(right.id) ? 1 : 0;
  if (leftPreferred !== rightPreferred) {
    return rightPreferred - leftPreferred;
  }

  const leftTracked = options.trackedFlightId && left.id === options.trackedFlightId ? 1 : 0;
  const rightTracked = options.trackedFlightId && right.id === options.trackedFlightId ? 1 : 0;
  if (leftTracked !== rightTracked) {
    return rightTracked - leftTracked;
  }

  const leftTerminal = TERMINAL_FLIGHT_STATES.has(left.state) ? 1 : 0;
  const rightTerminal = TERMINAL_FLIGHT_STATES.has(right.state) ? 1 : 0;
  if (leftTerminal !== rightTerminal) {
    return rightTerminal - leftTerminal;
  }

  const leftTs = left.completedAt ?? left.updatedAt ?? 0;
  const rightTs = right.completedAt ?? right.updatedAt ?? 0;
  if (leftTs !== rightTs) {
    return rightTs - leftTs;
  }

  return compareUtf8BytesDesc(left.id, right.id);
}

export interface CanAdoptCandidateOptions {
  readonly exactFlightId?: string;
  readonly expectedInvocationId?: string;
  readonly allowSameGenerationHandoff?: boolean;
}

/**
 * Decide whether a single incoming candidate is eligible for adoption under
 * monotonic generation floor, invocation identity, versioned supersession, and
 * same-generation transition legality.
 */
export function canAdoptFlightCandidate(
  tracker: FlightMonotonicTracker,
  candidate: FlightCandidateSnapshot,
  options: CanAdoptCandidateOptions = {},
): boolean {
  if (options.exactFlightId && candidate.id !== options.exactFlightId) {
    return false;
  }
  if (options.expectedInvocationId && candidate.invocationId !== options.expectedInvocationId) {
    return false;
  }

  // Monotonic generation floor check MUST run BEFORE any same-ID fast path.
  if (candidate.generation < tracker.observedGenerationFloor) {
    return false;
  }
  if (tracker.trackedGeneration !== null && candidate.generation < tracker.trackedGeneration) {
    return false;
  }

  if (candidate.supersededByFlightId || isFlightSupersededAtGeneration(tracker, candidate.id, candidate.generation)) {
    return false;
  }

  if (tracker.trackedFlightId !== null && candidate.id === tracker.trackedFlightId) {
    if (tracker.trackedGeneration !== null && tracker.trackedState !== null) {
      return canTransitionFlightState(tracker.trackedState, candidate.state, {
        fromGeneration: tracker.trackedGeneration,
        toGeneration: candidate.generation,
        allowIdempotentTerminal: true,
      });
    }
    return true;
  }

  // Different flight ID: strictly higher generation always allowed.
  if (tracker.trackedGeneration !== null && candidate.generation > tracker.trackedGeneration) {
    return true;
  }

  // If awaiting an explicit equal-gen successor, only flights in its chain are eligible at that generation.
  if (tracker.awaitedReplacement && candidate.generation <= tracker.awaitedReplacement.generation) {
    return tracker.awaitedReplacement.chainIds.has(candidate.id);
  }

  if (tracker.trackedFlightId === null) {
    return true;
  }

  return options.allowSameGenerationHandoff === true;
}

export interface ResolveAuthoritativeFlightOptions {
  readonly tracker: FlightMonotonicTracker;
  readonly expectedInvocationId?: string;
  readonly requestedSuccessor?: { readonly flightId: string; readonly generation: number } | null;
}

export interface AuthoritativeFlightResolution {
  readonly winner: FlightCandidateSnapshot | null;
  readonly floorGeneration: number;
  readonly awaitedReplacement: AwaitedSuccessorState | null;
}

/**
 * Pure two-pass authoritative flight selection over a consistent snapshot of
 * an invocation's flights:
 *  - Pass 1 computes the authoritative generation floor and records versioned
 *    supersessions ONLY at/above that floor.
 *  - Pass 2 filters out below-floor and superseded candidates, respects active
 *    same-generation successor chains without substituting unrelated equal-gen
 *    flights, discards stale pre-floor successor pointers, and ranks survivors
 *    using `compareFlightCandidates`.
 */
export function resolveAuthoritativeFlight(
  candidates: readonly FlightCandidateSnapshot[],
  options: ResolveAuthoritativeFlightOptions,
): AuthoritativeFlightResolution {
  const { tracker, expectedInvocationId } = options;

  const filtered = expectedInvocationId
    ? candidates.filter((c) => c.invocationId === expectedInvocationId)
    : [...candidates];

  // Pass 1: advance floor across all valid candidates for this invocation
  for (const c of filtered) {
    advanceObservedGenerationFloor(tracker, c.generation);
  }
  const floor = tracker.observedGenerationFloor;

  // Record versioned supersessions strictly at/above the authoritative floor
  const byId = new Map<string, FlightCandidateSnapshot>();
  for (const c of filtered) {
    const existing = byId.get(c.id);
    if (!existing || c.generation > existing.generation) {
      byId.set(c.id, c);
    }
    if (c.supersededByFlightId && c.generation >= floor) {
      recordFlightSupersession(tracker, c.id, c.generation);
    }
  }

  // Determine if an active equal-generation successor constraint applies
  let activeSuccessor: { flightId: string; generation: number } | null = null;
  const requested = options.requestedSuccessor ?? null;
  if (requested && requested.generation >= floor) {
    activeSuccessor = requested;
  } else if (tracker.awaitedReplacement && tracker.awaitedReplacement.generation >= floor) {
    activeSuccessor = {
      flightId: tracker.awaitedReplacement.flightId,
      generation: tracker.awaitedReplacement.generation,
    };
  }

  // Authoritative list state for trackedFlightId overrides stale pre-list target
  if (tracker.trackedFlightId) {
    const trackedInList = byId.get(tracker.trackedFlightId);
    if (trackedInList && trackedInList.generation >= floor && trackedInList.supersededByFlightId) {
      activeSuccessor = {
        flightId: trackedInList.supersededByFlightId,
        generation: trackedInList.generation,
      };
    }
  }

  let preferredIds: Set<string> | undefined;
  let nextAwaited: AwaitedSuccessorState | null = null;
  if (activeSuccessor && activeSuccessor.generation >= floor) {
    const chain = walkSameGenerationSuccessorChain(activeSuccessor.flightId, activeSuccessor.generation, byId);
    preferredIds = chain.visitedIds;
    nextAwaited = {
      flightId: chain.endpointId,
      generation: activeSuccessor.generation,
      chainIds: chain.visitedIds,
    };
  }

  // Pass 2: collect eligible non-superseded candidates at/above floor
  const eligible = filtered.filter((c) =>
    c.generation >= floor
    && !c.supersededByFlightId
    && !isFlightSupersededAtGeneration(tracker, c.id, c.generation),
  );

  if (eligible.length === 0) {
    tracker.awaitedReplacement = nextAwaited;
    return { winner: null, floorGeneration: floor, awaitedReplacement: nextAwaited };
  }

  const maxEligibleGen = eligible.reduce((max, c) => Math.max(max, c.generation), -Infinity);

  // If awaiting an explicit successor at maxEligibleGen and no strictly higher
  // generation exists, NEVER substitute an unrelated equal-generation flight.
  if (nextAwaited && maxEligibleGen <= nextAwaited.generation) {
    const chainEligible = eligible.filter((c) => nextAwaited!.chainIds.has(c.id));
    if (chainEligible.length === 0) {
      tracker.awaitedReplacement = nextAwaited;
      return { winner: null, floorGeneration: floor, awaitedReplacement: nextAwaited };
    }
    chainEligible.sort((a, b) =>
      compareFlightCandidates(a, b, { preferredIds, trackedFlightId: tracker.trackedFlightId }),
    );
    const winner = chainEligible[0]!;
    tracker.awaitedReplacement = null;
    tracker.trackedFlightId = winner.id;
    tracker.trackedGeneration = winner.generation;
    tracker.trackedState = winner.state;
    return { winner, floorGeneration: floor, awaitedReplacement: null };
  }

  eligible.sort((a, b) =>
    compareFlightCandidates(a, b, { preferredIds, trackedFlightId: tracker.trackedFlightId }),
  );
  const winner = eligible[0]!;
  tracker.awaitedReplacement = null;
  tracker.trackedFlightId = winner.id;
  tracker.trackedGeneration = winner.generation;
  tracker.trackedState = winner.state;
  return { winner, floorGeneration: floor, awaitedReplacement: null };
}

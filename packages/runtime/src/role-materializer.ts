/**
 * Isolated background Role Materializer, ephemeral in-memory view cache, and
 * viewer cursor store.
 *
 * Key invariants:
 * - User/agent-authored `routine.ts` executes ONLY inside an isolated child
 *   `bun` subprocess via `execSystemFile` (never `import()`ed in broker).
 * - Materialized role views are mutable, disposable in-memory cache entries
 *   (one latest entry per workspace + role, overwritten in place) — never
 *   persisted as append-only state on disk.
 * - Monotonic published `generation` per (workspace, role) fences publication
 *   so a slower/older run can never overwrite newer published state.
 * - `role_working_state` uses monotonic `revision` CAS + 16 KB hard cap.
 * - `role_viewer_cursors` advances monotonically via explicit `markSeen` (GET is
 *   100% side-effect-free), and `leftCutIds` is gated strictly on
 *   `collected[source].coverage === "complete"`.
 */

import {
  DEFAULT_SCOPE_TAXONOMY,
  type CitedRef,
  type MaterializationStore,
  type RoleLimitsConfig,
  type RoleMaterializationRecord,
  type RoleMaterializerError,
  type RoleMaterializerMode,
  type RoleMaterializerThrottleReason,
  type RoleStageLiveSlice,
  type RoleStageProvenance,
  type RoleStageRead,
  type RoleStageSinceLastSeen,
  type RoleWorkingStateRecord,
  type ScopeTaxonomy,
  type SourceCollectionStatus,
} from "@openscout/protocol";
import type { LocalEveRoleRecord } from "./eve-role-store.js";
import { sliceLiveByScope } from "./scope-facets.js";
import { execSystemFile, ProbeCommandError } from "./system-probes/exec.js";

export const MATERIALIZATIONS_DB_ENV = "OPENSCOUT_MATERIALIZATIONS_DB";
export const MAX_WORKING_STATE_BYTES = 16 * 1024;
export const MAX_VIEWER_CURSOR_ITEMS = 1_000;
export const DEFAULT_ROLE_BACKGROUND_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_UNCONFIGURED_DEBOUNCE_SEC = 15 * 60;

export type MaterializationStoreOptions = {
  path?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export type RoleRunState = {
  lastAttemptAt: number | null;
  lastError: RoleMaterializerError | null;
  throttleReason: RoleMaterializerThrottleReason | null;
  recentStartTimes: number[];
};

export type ViewerCursorRecord = {
  workspaceId: string;
  viewerId: string;
  roleSlug: string;
  lastSeenAt: number;
  lastSeenGeneration: number;
  lastSeenItems: Record<string, { kind: string; fingerprint: string }>;
  truncated: boolean;
};

export function resolveMaterializationsDbPath(_env: Record<string, string | undefined> = process.env): string {
  // Materialized role views are ephemeral in-memory caches, not durable state.
  return ":memory:";
}

function roleKey(workspaceId: string, roleSlug: string): string {
  return `${workspaceId}\0${roleSlug}`;
}

function cursorKey(workspaceId: string, viewerId: string, roleSlug: string): string {
  return `${workspaceId}\0${viewerId}\0${roleSlug}`;
}

/**
 * Mutable in-memory cache for role view materializations, working state, run
 * throttles, and viewer cursors. Keeps at most one latest view entry per
 * (workspace, role) overwritten in place and writes nothing to disk.
 */
export class InMemoryMaterializationStore implements MaterializationStore {
  readonly path: string;
  private readonly latestByRole = new Map<string, RoleMaterializationRecord>();
  private readonly runStates = new Map<string, RoleRunState>();
  private readonly workingStates = new Map<string, RoleWorkingStateRecord>();
  private readonly viewerCursors = new Map<string, ViewerCursorRecord>();

  constructor(_options: MaterializationStoreOptions = {}) {
    this.path = ":memory:";
  }

  close(): void {
    this.latestByRole.clear();
    this.runStates.clear();
    this.workingStates.clear();
    this.viewerCursors.clear();
  }

  async getLatest(roleSlug: string, workspaceId = "default"): Promise<RoleMaterializationRecord | null> {
    return this.latestByRole.get(roleKey(workspaceId, roleSlug)) ?? null;
  }

  async getByStateHash(
    roleSlug: string,
    stateHash: string,
    workspaceId = "default",
  ): Promise<RoleMaterializationRecord | null> {
    const latest = this.latestByRole.get(roleKey(workspaceId, roleSlug));
    if (!latest || latest.stateHash !== stateHash) return null;
    return latest;
  }

  async put(record: RoleMaterializationRecord): Promise<void> {
    this.latestByRole.set(roleKey(record.workspaceId, record.roleSlug), {
      ...record,
      snapshotItems: {},
    });
  }

  /**
   * Atomically replaces the mutable latest view entry fenced against stale or
   * concurrent writers, optionally committing a CAS-protected workingState update.
   */
  publishFenced(options: {
    expectedPriorGeneration: number;
    record: Omit<RoleMaterializationRecord, "generation">;
    workingStateUpdate?: {
      expectedRevision: number;
      nextState: Record<string, unknown> | null;
      updatedAt: number;
    };
  }): { ok: true; record: RoleMaterializationRecord } | { ok: false; code: "stale_generation" | "working_state_conflict" | "working_state_too_large" } {
    const { expectedPriorGeneration, record, workingStateUpdate } = options;

    if (workingStateUpdate) {
      const nextJson = JSON.stringify(workingStateUpdate.nextState ?? {});
      if (Buffer.byteLength(nextJson, "utf8") > MAX_WORKING_STATE_BYTES) {
        return { ok: false, code: "working_state_too_large" };
      }
    }

    const key = roleKey(record.workspaceId, record.roleSlug);
    const current = this.latestByRole.get(key);
    const currentGen = current?.generation ?? 0;
    if (currentGen !== expectedPriorGeneration) {
      return { ok: false, code: "stale_generation" };
    }

    if (workingStateUpdate) {
      const currentWs = this.workingStates.get(key);
      const currentRev = currentWs?.revision ?? 0;
      if (currentRev !== workingStateUpdate.expectedRevision) {
        return { ok: false, code: "working_state_conflict" };
      }
      this.workingStates.set(key, {
        workspaceId: record.workspaceId,
        roleSlug: record.roleSlug,
        revision: currentRev + 1,
        state: workingStateUpdate.nextState ? { ...workingStateUpdate.nextState } : {},
        updatedAt: workingStateUpdate.updatedAt,
      });
    }

    const published: RoleMaterializationRecord = {
      ...record,
      generation: currentGen + 1,
      snapshotItems: {},
    };
    this.latestByRole.set(key, published);
    return { ok: true, record: published };
  }

  getWorkingState(roleSlug: string, workspaceId = "default"): RoleWorkingStateRecord {
    const existing = this.workingStates.get(roleKey(workspaceId, roleSlug));
    if (!existing) {
      return { workspaceId, roleSlug, revision: 0, state: {}, updatedAt: 0 };
    }
    return existing;
  }

  getViewerCursor(viewerId: string, roleSlug: string, workspaceId = "default"): ViewerCursorRecord | null {
    return this.viewerCursors.get(cursorKey(workspaceId, viewerId, roleSlug)) ?? null;
  }

  /**
   * Monotonically advances a viewer cursor. An older tab acknowledging a lower
   * published generation can never roll back a newer seen cursor.
   */
  markSeen(input: {
    workspaceId?: string;
    viewerId: string;
    roleSlug: string;
    generation: number;
    seenItems: Record<string, { kind: string; fingerprint: string }>;
    seenAt: number;
  }): { advanced: boolean; cursor: ViewerCursorRecord } {
    const workspaceId = input.workspaceId ?? "default";
    const key = cursorKey(workspaceId, input.viewerId, input.roleSlug);
    const existing = this.viewerCursors.get(key);
    if (existing && input.generation < existing.lastSeenGeneration) {
      return { advanced: false, cursor: existing };
    }
    const entries = Object.entries(input.seenItems);
    const truncated = entries.length > MAX_VIEWER_CURSOR_ITEMS;
    const bounded = Object.fromEntries(entries.slice(0, MAX_VIEWER_CURSOR_ITEMS));
    const cursor: ViewerCursorRecord = {
      workspaceId,
      viewerId: input.viewerId,
      roleSlug: input.roleSlug,
      lastSeenAt: input.seenAt,
      lastSeenGeneration: input.generation,
      lastSeenItems: bounded,
      truncated,
    };
    this.viewerCursors.set(key, cursor);
    return { advanced: true, cursor };
  }

  getRunState(roleSlug: string, workspaceId = "default"): RoleRunState {
    const existing = this.runStates.get(roleKey(workspaceId, roleSlug));
    if (!existing) {
      return { lastAttemptAt: null, lastError: null, throttleReason: null, recentStartTimes: [] };
    }
    return existing;
  }

  saveRunState(roleSlug: string, state: RoleRunState, workspaceId = "default"): void {
    this.runStates.set(roleKey(workspaceId, roleSlug), {
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
      throttleReason: state.throttleReason,
      recentStartTimes: [...state.recentStartTimes],
    });
  }
}

export const SqliteMaterializationStore = InMemoryMaterializationStore;
export type SqliteMaterializationStore = InMemoryMaterializationStore;

export function openMaterializationStore(options: MaterializationStoreOptions = {}): InMemoryMaterializationStore {
  return new InMemoryMaterializationStore(options);
}

export function parseIntervalMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = raw.trim().toLowerCase().match(/^(\d+)\s*(s|m|h|d)$/);
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2];
  if (unit === "s") return n * 1000;
  if (unit === "m") return n * 60_000;
  if (unit === "h") return n * 3_600_000;
  if (unit === "d") return n * 86_400_000;
  return null;
}

export function isWithinQuietHours(quietHours: string | undefined, nowMs: number): boolean {
  if (!quietHours) return false;
  const match = quietHours.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!match) return false;
  const startMin = Number(match[1]) * 60 + Number(match[2]);
  const endMin = Number(match[3]) * 60 + Number(match[4]);
  const d = new Date(nowMs);
  const currentMin = d.getHours() * 60 + d.getMinutes();
  if (startMin === endMin) return false;
  if (startMin < endMin) return currentMin >= startMin && currentMin < endMin;
  return currentMin >= startMin || currentMin < endMin;
}

export function evaluateLimitsThrottle(
  limits: RoleLimitsConfig | undefined,
  runState: RoleRunState,
  inFlightCount: number,
  nowMs: number,
): RoleMaterializerThrottleReason | null {
  const maxRunning = limits?.maxRunning ?? 1;
  if (inFlightCount >= maxRunning) return "max_running";
  if (isWithinQuietHours(limits?.quietHours, nowMs)) return "quiet_hours";
  if (limits?.startsPerHour !== undefined && limits.startsPerHour > 0) {
    const hourAgo = nowMs - 3_600_000;
    const recentCount = runState.recentStartTimes.filter((ts) => ts >= hourAgo).length;
    if (recentCount >= limits.startsPerHour) return "rate_limited";
  }
  return null;
}

export type MaterializeDecision =
  | { run: true; reason: "forced" | "initial" | "definition_changed" | "scope_changed" | "interval_elapsed" }
  | { run: false; reason: "up_to_date" | "debouncing" | "already_refreshing" | RoleMaterializerThrottleReason };

export function shouldMaterializeRole(options: {
  role: LocalEveRoleRecord;
  currentStateHash: string;
  latest: RoleMaterializationRecord | null;
  runState: RoleRunState;
  inFlightCount: number;
  nowMs: number;
  force?: boolean;
}): MaterializeDecision {
  const { role, currentStateHash, latest, runState, inFlightCount, nowMs, force } = options;
  if (inFlightCount >= (role.limits?.maxRunning ?? 1)) {
    return { run: false, reason: "already_refreshing" };
  }
  if (force) {
    return { run: true, reason: "forced" };
  }
  const throttle = evaluateLimitsThrottle(role.limits, runState, inFlightCount, nowMs);
  if (throttle) {
    return { run: false, reason: throttle };
  }
  if (!latest) {
    return { run: true, reason: "initial" };
  }
  if (
    role.definitionDigest &&
    latest.definitionDigest !== undefined &&
    latest.definitionDigest !== role.definitionDigest
  ) {
    return { run: true, reason: "definition_changed" };
  }
  const triggers = role.routine?.triggers;
  const everyMs = parseIntervalMs(triggers?.every);
  const scopeChangeEnabled =
    triggers?.onScopeChange !== undefined ||
    (everyMs === null && triggers === undefined);
  if (scopeChangeEnabled && latest.stateHash !== currentStateHash) {
    const debounceSec =
      triggers?.onScopeChange?.debounceSec ?? DEFAULT_UNCONFIGURED_DEBOUNCE_SEC;
    const debounceMs = debounceSec * 1000;
    if (runState.lastAttemptAt !== null && nowMs - runState.lastAttemptAt < debounceMs) {
      return { run: false, reason: "debouncing" };
    }
    return { run: true, reason: "scope_changed" };
  }
  if (everyMs !== null && nowMs - latest.materializedAt >= everyMs) {
    return { run: true, reason: "interval_elapsed" };
  }
  return { run: false, reason: "up_to_date" };
}

export function buildDefaultRemixPayload(
  role: LocalEveRoleRecord,
  live: RoleStageLiveSlice,
): { payload: Record<string, unknown>; citedRefs: CitedRef[] } {
  const citedRefs: CitedRef[] = [];
  for (const item of [...live.approvals, ...live.sessions, ...live.prs, ...live.issues, ...live.shows, ...live.memories]) {
    citedRefs.push({ kind: item.kind, id: item.id, fingerprint: item.fingerprint });
  }
  const counts = live.counts ?? {
    sessions: live.sessions.length,
    prs: live.prs.length,
    issues: live.issues.length,
    approvals: live.approvals.length,
    shows: live.shows.length,
    memories: live.memories.length,
  };
  const parts: string[] = [];
  if (counts.approvals > 0) parts.push(`${counts.approvals} approval${counts.approvals === 1 ? "" : "s"}`);
  if (counts.sessions > 0) parts.push(`${counts.sessions} session${counts.sessions === 1 ? "" : "s"}`);
  if (counts.prs > 0) parts.push(`${counts.prs} PR${counts.prs === 1 ? "" : "s"}`);
  if (counts.issues > 0) parts.push(`${counts.issues} issue${counts.issues === 1 ? "" : "s"}`);
  if (counts.shows > 0) parts.push(`${counts.shows} Show${counts.shows === 1 ? "" : "s"}`);
  const headline = parts.length > 0 ? `${role.title}: ${parts.join(" · ")}` : `${role.title}: nothing matching right now`;
  return {
    payload: {
      headline,
      counts,
      pinnedMemories: live.memories.filter((m) => m.pinned).map((m) => ({ id: m.id, title: m.title, body: m.body })),
      topItems: [...live.approvals, ...live.prs, ...live.issues, ...live.sessions]
        .slice(0, 12)
        .map((i) => ({ id: i.id, kind: i.kind, title: i.title, url: i.url ?? null })),
    },
    citedRefs,
  };
}

const ROUTINE_RESULT_SENTINEL = "__SCOUT_ROUTINE_RESULT__";

const RUN_ROUTINE_SUBPROCESS_SCRIPT = `
import { pathToFileURL } from "node:url";
console.log = console.error;
console.info = console.error;
const input = JSON.parse(await Bun.stdin.text());
const mod = await import(pathToFileURL(input.routineFilePath).href);
const exported = mod.default ?? mod;
const fn = typeof exported === "function"
  ? exported
  : typeof exported?.materialize === "function"
    ? exported.materialize
    : typeof mod.materialize === "function"
      ? mod.materialize
      : null;

if (!fn) {
  process.stdout.write("\\n${ROUTINE_RESULT_SENTINEL}" + JSON.stringify({ useDefault: true }));
  process.exit(0);
}

const result = await fn({
  role: input.role,
  live: input.live,
  previous: input.previous,
  workingState: input.workingState,
  collected: input.collected,
  instructions: input.instructions,
});

process.stdout.write("\\n${ROUTINE_RESULT_SENTINEL}" + JSON.stringify({ useDefault: false, result }));
`;

function sanitizeCitedRefs(raw: unknown): CitedRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: CitedRef[] = [];
  for (const item of raw) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).kind === "string" &&
      typeof (item as Record<string, unknown>).id === "string" &&
      typeof (item as Record<string, unknown>).fingerprint === "string"
    ) {
      out.push({
        kind: (item as Record<string, unknown>).kind as string,
        id: (item as Record<string, unknown>).id as string,
        fingerprint: (item as Record<string, unknown>).fingerprint as string,
      });
    }
  }
  return out;
}

export async function executeRoutineSubprocess(options: {
  role: LocalEveRoleRecord;
  live: RoleStageLiveSlice;
  previous: RoleMaterializationRecord | null;
  workingState: Record<string, unknown>;
  collected: Readonly<Record<string, SourceCollectionStatus>>;
  timeoutMs: number;
}): Promise<{
  payload: Record<string, unknown>;
  citedRefs: CitedRef[];
  artifactPath: string | null;
  hasWorkingStateUpdate: boolean;
  nextWorkingState: Record<string, unknown> | null;
}> {
  const { role, live, previous, workingState, collected, timeoutMs } = options;
  if (!role.routineFilePath) {
    const def = buildDefaultRemixPayload(role, live);
    return { ...def, artifactPath: null, hasWorkingStateUpdate: false, nextWorkingState: null };
  }

  const inputPayload = JSON.stringify({
    routineFilePath: role.routineFilePath,
    role: {
      workspaceId: role.workspaceId,
      ownerId: role.ownerId,
      slug: role.slug,
      title: role.title,
      scope: role.scope,
    },
    live,
    previous: previous
      ? {
          generation: previous.generation,
          payload: previous.payload,
          stateHash: previous.stateHash,
          materializedAt: previous.materializedAt,
        }
      : null,
    workingState,
    collected,
    instructions: role.instructions,
  });

  let stdout: string;
  try {
    const res = await execSystemFile(process.execPath, ["-e", RUN_ROUTINE_SUBPROCESS_SCRIPT], {
      cwd: role.folderPath,
      timeoutMs,
      input: inputPayload,
      probeId: "eve-role-materialize",
    });
    stdout = res.stdout;
  } catch (error) {
    if (error instanceof ProbeCommandError) {
      throw new Error(error.stderr?.trim() || error.message);
    }
    throw error;
  }

  const sentinelIdx = stdout.lastIndexOf(ROUTINE_RESULT_SENTINEL);
  if (sentinelIdx === -1) {
    throw new Error("routine.ts subprocess exited without emitting a valid result sentinel");
  }
  const parsed = JSON.parse(stdout.slice(sentinelIdx + ROUTINE_RESULT_SENTINEL.length).trim() || "{}") as {
    useDefault?: boolean;
    result?: {
      payload?: Record<string, unknown>;
      citedRefs?: unknown;
      artifactPath?: string | null;
      workingState?: Record<string, unknown> | null;
    };
  };

  if (parsed.useDefault || !parsed.result) {
    const def = buildDefaultRemixPayload(role, live);
    return { ...def, artifactPath: null, hasWorkingStateUpdate: false, nextWorkingState: null };
  }

  const payload =
    parsed.result.payload && typeof parsed.result.payload === "object"
      ? parsed.result.payload
      : (parsed.result as unknown as Record<string, unknown>);
  const citedRefs = sanitizeCitedRefs(parsed.result.citedRefs) ?? buildDefaultRemixPayload(role, live).citedRefs;
  const artifactPath = typeof parsed.result.artifactPath === "string" ? parsed.result.artifactPath : null;
  const hasWorkingStateUpdate = Object.prototype.hasOwnProperty.call(parsed.result, "workingState") && parsed.result.workingState !== undefined;
  const nextWorkingState =
    hasWorkingStateUpdate && parsed.result.workingState !== null && typeof parsed.result.workingState === "object"
      ? parsed.result.workingState
      : null;
  return { payload, citedRefs, artifactPath, hasWorkingStateUpdate, nextWorkingState };
}

function sourceKeyForItemKind(kind: string): string {
  switch (kind) {
    case "pr":
    case "issue":
      return "github";
    case "session":
      return "radar";
    case "work_item":
      return "workItems";
    case "flight":
      return "flights";
    case "conversation":
      return "conversations";
    case "approval":
      return "approvals";
    case "show":
      return "shows";
    case "memory":
      return "memory";
    default:
      return kind;
  }
}

export function buildSnapshotItemMap(live: RoleStageLiveSlice): Record<string, { kind: string; fingerprint: string }> {
  const out: Record<string, { kind: string; fingerprint: string }> = {};
  for (const item of [
    ...live.sessions,
    ...(live.workItems ?? []),
    ...(live.flights ?? []),
    ...(live.conversations ?? []),
    ...live.prs,
    ...live.issues,
    ...live.approvals,
    ...live.shows,
    ...live.memories,
  ]) {
    out[item.id] = { kind: item.kind, fingerprint: item.fingerprint };
  }
  return out;
}

export function computeProvenanceDiff(
  latest: RoleMaterializationRecord | null,
  currentItemFingerprints: ReadonlyMap<string, string>,
): { staleRefs: string[]; newSinceMaterializedIds: string[] } {
  if (!latest) {
    return {
      staleRefs: [],
      newSinceMaterializedIds: Array.from(currentItemFingerprints.keys()).sort(),
    };
  }
  const staleRefs: string[] = [];
  for (const ref of latest.citedRefs) {
    const liveFp = currentItemFingerprints.get(ref.id);
    if (liveFp === undefined || liveFp !== ref.fingerprint) {
      staleRefs.push(ref.id);
    }
  }
  const snapshotSet = new Set(latest.snapshotItemIds);
  const newSinceMaterializedIds: string[] = [];
  for (const id of currentItemFingerprints.keys()) {
    if (!snapshotSet.has(id)) {
      newSinceMaterializedIds.push(id);
    }
  }
  staleRefs.sort();
  newSinceMaterializedIds.sort();
  return { staleRefs, newSinceMaterializedIds };
}

export function computeSinceLastSeen(
  cursor: ViewerCursorRecord | null,
  currentItems: Readonly<Record<string, { kind: string; fingerprint: string }>>,
  collected: Readonly<Record<string, SourceCollectionStatus>>,
): RoleStageSinceLastSeen | null {
  if (!cursor) return null;
  const newIds: string[] = [];
  const changedIds: string[] = [];
  const leftCutIds: string[] = [];

  for (const [id, cur] of Object.entries(currentItems)) {
    const prev = cursor.lastSeenItems[id];
    if (!prev) {
      newIds.push(id);
    } else if (prev.fingerprint !== cur.fingerprint) {
      changedIds.push(id);
    }
  }

  // Only report an item as "left this cut" when its source observation is complete.
  // Capped, partial, or failed scans never invent departures or closures.
  for (const [id, prev] of Object.entries(cursor.lastSeenItems)) {
    if (currentItems[id]) continue;
    const src = collected[sourceKeyForItemKind(prev.kind)];
    if (src && src.ok && src.coverage === "complete") {
      leftCutIds.push(id);
    }
  }

  newIds.sort();
  changedIds.sort();
  leftCutIds.sort();
  return {
    viewerId: cursor.viewerId,
    lastSeenAt: cursor.lastSeenAt,
    lastSeenGeneration: cursor.lastSeenGeneration,
    newIds,
    changedIds,
    leftCutIds,
    truncated: cursor.truncated,
  };
}

export type RoleMaterializerOptions = {
  store: SqliteMaterializationStore;
  taxonomy?: ScopeTaxonomy;
  now?: () => number;
};

export class RoleMaterializer {
  readonly store: SqliteMaterializationStore;
  private readonly taxonomy: ScopeTaxonomy;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<RoleMaterializationRecord | null>>();

  constructor(options: RoleMaterializerOptions) {
    this.store = options.store;
    this.taxonomy = options.taxonomy ?? DEFAULT_SCOPE_TAXONOMY;
    this.now = options.now ?? Date.now;
  }

  isRefreshing(roleSlug: string, workspaceId = "default"): boolean {
    return this.inFlight.has(`${workspaceId}:${roleSlug}`);
  }

  getWorkingState(roleSlug: string, workspaceId = "default"): RoleWorkingStateRecord {
    return this.store.getWorkingState(roleSlug, workspaceId);
  }

  markSeen(input: {
    workspaceId?: string;
    viewerId: string;
    roleSlug: string;
    generation: number;
    seenItems: Record<string, { kind: string; fingerprint: string }>;
  }): { advanced: boolean; cursor: ViewerCursorRecord } {
    return this.store.markSeen({ ...input, seenAt: this.now() });
  }

  async buildStageRead(options: {
    role: LocalEveRoleRecord;
    allLive: RoleStageLiveSlice;
    collected: Readonly<Record<string, SourceCollectionStatus>>;
    taxonomy?: ScopeTaxonomy;
    viewerId?: string;
    limitPerKind?: number;
  }): Promise<RoleStageRead> {
    const { role, allLive, collected, limitPerKind, viewerId } = options;
    const taxonomy = options.taxonomy ?? this.taxonomy;
    const sliced = sliceLiveByScope(role.scope, allLive, {
      roleSlug: role.slug,
      taxonomy,
      limitPerKind,
    });
    const latest = await this.store.getLatest(role.slug, role.workspaceId);
    const runState = this.store.getRunState(role.slug, role.workspaceId);
    const { staleRefs, newSinceMaterializedIds } = computeProvenanceDiff(latest, sliced.itemFingerprints);

    // Compute full pre-clip item map for viewer cursor delta
    const fullItemMap: Record<string, { kind: string; fingerprint: string }> = {};
    for (const [id, fp] of sliced.itemFingerprints.entries()) {
      const kind = id.split(":")[0] ?? "item";
      fullItemMap[id] = { kind, fingerprint: fp };
    }
    const cursor = viewerId ? this.store.getViewerCursor(viewerId, role.slug, role.workspaceId) : null;
    const sinceLastSeen = computeSinceLastSeen(cursor, fullItemMap, collected);

    const provenance: RoleStageProvenance = {
      collected,
      aggregatedAt: latest?.materializedAt ?? null,
      publishedGeneration: latest?.generation ?? 0,
      lastAttemptAt: runState.lastAttemptAt,
      lastError: runState.lastError,
      throttleReason: runState.throttleReason,
      stateHash: sliced.stateHash,
      materializedStateHash: latest?.stateHash ?? null,
      refreshing: this.isRefreshing(role.slug, role.workspaceId),
      staleRefs,
      newSinceMaterializedIds,
      ...(viewerId ? { sinceLastSeen } : {}),
    };

    return {
      schema: "scout.role-stage/v1",
      role: {
        workspaceId: role.workspaceId,
        ownerId: role.ownerId,
        slug: role.slug,
        title: role.title,
        summary: role.summary,
        scope: sliced.normalizedScope,
        binding: role.binding ?? null,
        hasView: role.hasView,
        origin: role.origin,
        viewDigest: role.viewDigest,
        definitionDigest: role.definitionDigest,
        configError: role.configError ?? null,
        routine: role.routine,
        limits: role.limits,
      },
      provenance,
      materialized: {
        data: latest?.payload ?? null,
        artifactPath: latest?.artifactPath ?? null,
        mode: latest?.mode ?? null,
        durationMs: latest?.durationMs ?? null,
      },
      live: sliced.live,
    };
  }

  async materialize(options: {
    role: LocalEveRoleRecord;
    allLive: RoleStageLiveSlice;
    collected: Readonly<Record<string, SourceCollectionStatus>>;
    taxonomy?: ScopeTaxonomy;
    viewerId?: string;
    force?: boolean;
  }): Promise<{
    ran: boolean;
    reason: string;
    record: RoleMaterializationRecord | null;
    stage: RoleStageRead;
  }> {
    const { role, allLive, collected, force, viewerId } = options;
    const taxonomy = options.taxonomy ?? this.taxonomy;
    const key = `${role.workspaceId}:${role.slug}`;

    const existingInFlight = this.inFlight.get(key);
    if (existingInFlight) {
      const record = await existingInFlight;
      const stage = await this.buildStageRead({ role, allLive, collected, taxonomy, viewerId });
      return { ran: false, reason: "already_refreshing", record, stage };
    }

    let ran = false;
    let reason = "up_to_date";

    const work = (async (): Promise<RoleMaterializationRecord | null> => {
      const nowMs = this.now();
      const sliced = sliceLiveByScope(role.scope, allLive, {
        roleSlug: role.slug,
        taxonomy,
      });
      const latest = await this.store.getLatest(role.slug, role.workspaceId);
      const runState = this.store.getRunState(role.slug, role.workspaceId);
      const priorWorkingState = this.store.getWorkingState(role.slug, role.workspaceId);

      const decision = shouldMaterializeRole({
        role,
        currentStateHash: sliced.stateHash,
        latest,
        runState,
        inFlightCount: 0,
        nowMs,
        force,
      });

      if (!decision.run) {
        reason = decision.reason;
        if (decision.reason === "quiet_hours" || decision.reason === "rate_limited") {
          this.store.saveRunState(
            role.slug,
            { ...runState, throttleReason: decision.reason },
            role.workspaceId,
          );
        }
        return latest;
      }

      ran = true;
      reason = decision.reason;
      const hourAgo = nowMs - 3_600_000;
      const nextStarts = [...runState.recentStartTimes.filter((ts) => ts >= hourAgo), nowMs];
      this.store.saveRunState(
        role.slug,
        {
          lastAttemptAt: nowMs,
          lastError: runState.lastError,
          throttleReason: null,
          recentStartTimes: nextStarts,
        },
        role.workspaceId,
      );

      const startedAt = this.now();
      const timeoutMs = (role.limits?.timeoutSec ?? 30) * 1000;

      try {
        const out = await executeRoutineSubprocess({
          role,
          live: sliced.live,
          previous: latest,
          workingState: priorWorkingState.state,
          collected,
          timeoutMs,
        });
        const finishedAt = this.now();
        const published = this.store.publishFenced({
          expectedPriorGeneration: latest?.generation ?? 0,
          record: {
            workspaceId: role.workspaceId,
            ownerId: role.ownerId,
            roleSlug: role.slug,
            scopeExpr: sliced.normalizedScope,
            stateHash: sliced.stateHash,
            definitionDigest: role.definitionDigest ?? null,
            mode: role.routine?.mode ?? "script",
            payload: out.payload,
            citedRefs: out.citedRefs,
            snapshotItemIds: Array.from(sliced.itemFingerprints.keys()).sort(),
            snapshotItems: {},
            sourceCollected: collected,
            artifactPath: out.artifactPath,
            durationMs: Math.max(0, finishedAt - startedAt),
            materializedAt: finishedAt,
          },
          workingStateUpdate: out.hasWorkingStateUpdate
            ? {
                expectedRevision: priorWorkingState.revision,
                nextState: out.nextWorkingState,
                updatedAt: finishedAt,
              }
            : undefined,
        });

        if (!published.ok) {
          this.store.saveRunState(
            role.slug,
            {
              lastAttemptAt: nowMs,
              lastError: {
                message: `Publication fenced (${published.code})`,
                at: finishedAt,
                code: published.code,
              },
              throttleReason: null,
              recentStartTimes: nextStarts,
            },
            role.workspaceId,
          );
          return await this.store.getLatest(role.slug, role.workspaceId);
        }

        this.store.saveRunState(
          role.slug,
          {
            lastAttemptAt: nowMs,
            lastError: null,
            throttleReason: null,
            recentStartTimes: nextStarts,
          },
          role.workspaceId,
        );
        return published.record;
      } catch (error) {
        const errAt = this.now();
        const message = error instanceof Error ? error.message : String(error);
        this.store.saveRunState(
          role.slug,
          {
            lastAttemptAt: nowMs,
            lastError: { message, at: errAt, code: "routine_failed" },
            throttleReason: null,
            recentStartTimes: nextStarts,
          },
          role.workspaceId,
        );
        return latest;
      }
    })();

    this.inFlight.set(key, work);
    let record: RoleMaterializationRecord | null;
    try {
      record = await work;
    } finally {
      this.inFlight.delete(key);
    }
    const stage = await this.buildStageRead({ role, allLive, collected, taxonomy, viewerId });
    return { ran, reason, record, stage };
  }
}

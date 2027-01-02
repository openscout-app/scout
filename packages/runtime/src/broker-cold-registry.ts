import {
  flightCompletion,
  isCollaborationTerminalState,
  workSwarmNodeOf,
  workSwarmRootOf,
  type CollaborationRecord,
  type InvocationRequest,
} from "@openscout/protocol";
import {
  AGENT_ACTIVITY_KEYS,
  ENDPOINT_ACTIVITY_KEYS,
  agentDirectory,
  endpointDirectory,
  conversationDirectory,
  indexedCollection,
  isAgentOnActiveField,
  isCollaborationDormant,
  isEndpointOnActiveField,
  type RuntimeRegistrySnapshot,
} from "./registry.js";
import { isTerminalFlightState } from "./broker-local-invocation-helpers.js";

const HOUR_MS = 60 * 60 * 1000;
const MIN_REAL_EPOCH_MS = 1_000_000_000_000;

/**
 * Two tunable recency window constants governing broker in-memory residency.
 *
 * Shift these two values over time to adjust how aggressively the broker
 * biases toward recent state in RAM. Anything older stays durable in SQLite /
 * Spine and is fetched fresh on demand instead of remaining resident.
 */
export const BROKER_HOT_RECENCY_HOURS = 24;
export const BROKER_WARM_RECENCY_HOURS = 72;

export const BROKER_HOT_RECENCY_MS = BROKER_HOT_RECENCY_HOURS * HOUR_MS;
export const BROKER_WARM_RECENCY_MS = BROKER_WARM_RECENCY_HOURS * HOUR_MS;

export const BROKER_RECENCY_ENV_VARS = {
  hotHours: "OPENSCOUT_BROKER_HOT_RECENCY_HOURS",
  warmHours: "OPENSCOUT_BROKER_WARM_RECENCY_HOURS",
} as const;

export type BrokerRecencyPolicy = {
  /** Fast in-memory hot payload window (default 24h). */
  hotWindowMs: number;
  /** Extended warm residency window for participant pinning on quiet active work (default 72h). */
  warmWindowMs: number;
};

export type BrokerRecencyOptions = {
  hotWindowMs?: number;
  warmWindowMs?: number;
  env?: NodeJS.ProcessEnv;
};

function parsePositiveHoursEnv(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed * HOUR_MS;
}

export function resolveBrokerRecencyPolicy(options: BrokerRecencyOptions = {}): BrokerRecencyPolicy {
  const env = options.env ?? process.env;
  const hotRaw = options.hotWindowMs
    ?? parsePositiveHoursEnv(env[BROKER_RECENCY_ENV_VARS.hotHours])
    ?? BROKER_HOT_RECENCY_MS;
  const warmRaw = options.warmWindowMs
    ?? parsePositiveHoursEnv(env[BROKER_RECENCY_ENV_VARS.warmHours])
    ?? BROKER_WARM_RECENCY_MS;
  const hotWindowMs = hotRaw === Infinity ? Infinity : Math.max(0, Number.isFinite(hotRaw) ? hotRaw : BROKER_HOT_RECENCY_MS);
  const warmCandidate = warmRaw === Infinity ? Infinity : Math.max(0, Number.isFinite(warmRaw) ? warmRaw : BROKER_WARM_RECENCY_MS);
  return {
    hotWindowMs,
    warmWindowMs: Math.max(hotWindowMs, warmCandidate),
  };
}

function normalizeEpochMs(value: unknown): number {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? (/^\d+(\.\d+)?$/u.test(value.trim()) ? Number(value.trim()) : Date.parse(value))
      : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric;
}

/**
 * True when a record's timestamp is demonstrably older than `windowMs`
 * relative to `now`. Small synthetic unit-test clocks (`< 1e12` compared
 * against a real wall-clock `now`) are not evicted by wall-clock age so
 * count-based tests keep deterministic behavior; real epoch timestamps
 * (`>= 1e12`) and matching test clocks are always checked strictly.
 */
export function isAgedPastRecencyWindow(
  timestampMs: number | undefined,
  windowMs: number,
  now = Date.now(),
): boolean {
  if (windowMs === Infinity || !Number.isFinite(windowMs)) return false;
  if (windowMs <= 0) return true;
  const ts = normalizeEpochMs(timestampMs);
  if (ts <= 0) return false;
  if (now >= MIN_REAL_EPOCH_MS && ts < MIN_REAL_EPOCH_MS) return false;
  return now - ts > windowMs;
}

export function directoryRecordActivityAt(
  record: { createdAt?: number; updatedAt?: number; metadata?: Record<string, unknown> } | undefined,
  keys: readonly string[],
): number {
  if (!record) return 0;
  let latest = Math.max(normalizeEpochMs(record.updatedAt), normalizeEpochMs(record.createdAt));
  const metadata = record.metadata;
  if (metadata) {
    for (const key of keys) {
      latest = Math.max(latest, normalizeEpochMs(metadata[key]));
    }
  }
  return latest;
}

export function isActiveCollaborationWithinWarmWindow(
  record: CollaborationRecord,
  recency: BrokerRecencyPolicy,
  now = Date.now(),
): boolean {
  if (isCollaborationTerminalState(record) || isCollaborationDormant(record)) return false;
  if (record.kind === "work_item" && record.state === "working") return true;
  const ts = Math.max(normalizeEpochMs(record.updatedAt), normalizeEpochMs(record.createdAt));
  return !isAgedPastRecencyWindow(ts, recency.warmWindowMs, now);
}

/** Parent, swarm root/task, and prerequisite work-item ids that must remain resident with a retained record. */
export function collaborationDependencyIds(record: CollaborationRecord): string[] {
  const deps: string[] = [];
  if (record.parentId) deps.push(record.parentId);
  if (record.kind === "work_item") {
    const node = workSwarmNodeOf(record);
    if (node) {
      if (node.rootWorkId) deps.push(node.rootWorkId);
      for (const depId of node.needs) {
        if (depId) deps.push(depId);
      }
    }
    const root = workSwarmRootOf(record);
    if (root) {
      for (const taskId of root.taskWorkIds) {
        if (taskId) deps.push(taskId);
      }
    }
  }
  return deps;
}

function workParticipants(r: CollaborationRecord) {
  return [r.ownerId, r.createdById, r.nextMoveOwnerId,
    ...(r.kind === "work_item" ? [r.requestedById, r.waitingOn?.targetId] : [r.askedById, r.answeredById])];
}

/** A newly arrived flight or work item can reference an entirely cold thread. */
export function warmParticipants(view: RuntimeRegistrySnapshot, record: InvocationRequest | CollaborationRecord) {
  if (!indexedCollection(view.actors)) return;
  const ids = new Set<string>();
  if ("targetAgentId" in record) {
    ids.add(record.requesterId);
    ids.add(record.targetAgentId);
  } else {
    if (isCollaborationTerminalState(record)) return;
    for (const id of workParticipants(record)) if (id) ids.add(id);
  }
  if (record.conversationId) {
    indexedCollection(view.conversations)?.pin([record.conversationId]);
    for (const id of view.conversations[record.conversationId]?.participantIds ?? []) ids.add(id);
  }
  indexedCollection(view.actors)?.pin(ids);
  indexedCollection(view.agents)?.pin(ids);
}

export function pinRegistry(
  snapshot: RuntimeRegistrySnapshot,
  active: Iterable<InvocationRequest>,
  options: { now?: number; recency?: BrokerRecencyPolicy } = {},
) {
  const now = options.now ?? Date.now();
  const recency = options.recency ?? resolveBrokerRecencyPolicy();
  const mandatoryIds = new Set<string>();
  const chats = new Set(Object.values(snapshot.bindings).map(b => b.conversationId));
  for (const f of Object.values(snapshot.flights)) {
    if (isTerminalFlightState(f.state) && !flightCompletion(f)?.awaitingFinal) continue;
    mandatoryIds.add(f.requesterId);
    mandatoryIds.add(f.targetAgentId);
  }
  for (const inv of active) {
    mandatoryIds.add(inv.requesterId);
    mandatoryIds.add(inv.targetAgentId);
    if (inv.conversationId) chats.add(inv.conversationId);
  }
  for (const r of Object.values(snapshot.collaborationRecords)) {
    if (!isActiveCollaborationWithinWarmWindow(r, recency, now)) continue;
    if (r.conversationId) chats.add(r.conversationId);
    for (const id of workParticipants(r)) if (id) mandatoryIds.add(id);
  }
  const conversations = indexedCollection(snapshot.conversations);
  if (!conversations) return chats;
  const directory = conversationDirectory(snapshot.conversations);
  for (const id of chats) {
    const parent = directory[id]?.parentConversationId;
    if (parent) chats.add(parent);
    for (const actor of directory[id]?.participantIds ?? []) mandatoryIds.add(actor);
  }
  conversations.pin(chats);
  const ids = new Set<string>(mandatoryIds);
  const agents = agentDirectory(snapshot.agents);
  for (const a of Object.values(agents)) {
    if (!isAgentOnActiveField(a)) continue;
    const source = a.metadata?.source;
    if (a.metadata?.managedByScout === true || !source || source === "relay-agent-registry" || source === "scout-managed") {
      const activityAt = directoryRecordActivityAt(a, AGENT_ACTIVITY_KEYS);
      if (isAgedPastRecencyWindow(activityAt, recency.hotWindowMs, now)) continue;
      ids.add(a.id);
      if (a.ownerId) ids.add(a.ownerId);
    }
  }
  const endpoints = Object.values(endpointDirectory(snapshot.endpoints));
  const pinnedEndpoints = new Set<string>();
  for (const e of endpoints) {
    if (!isEndpointOnActiveField(e)) continue;
    if (mandatoryIds.has(e.agentId)) {
      pinnedEndpoints.add(e.id);
      continue;
    }
    if (e.metadata?.managedByScout === true || !["offline", "stopped", "failed", "superseded", "unreachable"].includes(e.state)) {
      const ownerAgent = agents[e.agentId];
      if (ownerAgent && !isAgentOnActiveField(ownerAgent)) continue;
      const endpointAt = directoryRecordActivityAt(e, ENDPOINT_ACTIVITY_KEYS);
      const agentAt = directoryRecordActivityAt(ownerAgent, AGENT_ACTIVITY_KEYS);
      const activityAt = endpointAt || agentAt;
      if (isAgedPastRecencyWindow(activityAt, recency.hotWindowMs, now)) continue;
      pinnedEndpoints.add(e.id);
      ids.add(e.agentId);
    }
  }
  for (const id of ids) if (agents[id]?.ownerId) ids.add(agents[id]!.ownerId!);
  for (const [view, keep] of [[snapshot.actors, ids], [snapshot.agents, ids], [snapshot.endpoints, pinnedEndpoints]] as const) {
    const collection = indexedCollection(view)!;
    collection.pin(keep);
    for (const id of collection.hot.keys()) if (!keep.has(id)) collection.hot.delete(id);
  }
  return chats;
}

import { createHash } from "node:crypto";
import {
  projectFlightRecord,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type ConversationReadCursor,
  type DeliveryIntent,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type NodeDefinition,
} from "@openscout/protocol";
import type { BrokerCommittedEntryPublisher } from "../broker-durable-store.js";
import type { BrokerJournalEntry } from "../broker-journal.js";
import {
  createRuntimeRegistrySnapshot,
  type RuntimeActorIdentity,
  type RuntimeRegistrySnapshot,
} from "../registry.js";
import type { SpineReaderPool } from "./reader.js";
import {
  memberCompositeId,
  type SpineActorRecord,
  type SpineBlobRef,
  type SpineCollection,
  type SpineCommand,
  type SpineConversationRecord,
  type SpineDeliveryRecord,
  type SpineEndpointRecord,
  type SpineFlightRecord,
  type SpineInvocationRecord,
  type SpineMemberRecord,
  type SpineMessageRecord,
  type SpineNodeRecord,
  type SpineRecordObject,
} from "./types.js";
import type { SpineWriter } from "./writer.js";

export type SpineShadowStats = {
  mirroredBatches: number;
  mirroredEntries: number;
  ignoredEntries: number;
  errorCount: number;
  lastSeq: number;
  lastError: string | null;
};

export type LegacyShadowState = {
  snapshot: RuntimeRegistrySnapshot;
  deliveries?: ReadonlyMap<string, DeliveryIntent> | Record<string, DeliveryIntent>;
};

export type ShadowDivergenceKind = "missing_in_spine" | "extra_in_spine" | "hash_mismatch";

export type ShadowDivergence = {
  collection: string;
  id: string;
  kind: ShadowDivergenceKind;
  legacyHash?: string;
  spineHash?: string;
  legacyRecord?: unknown;
  spineRecord?: unknown;
};

export type ShadowCollectionSummary = {
  legacy: number;
  spine: number;
  matched: number;
  diverged: number;
  retainedHistorical?: number;
};

export type ShadowVerificationReport = {
  ok: boolean;
  matched: number;
  divergences: ShadowDivergence[];
  counts: Record<string, ShadowCollectionSummary>;
};

export type VerifyShadowOptions = {
  /** Maximum mismatch record samples retained in `divergences` (default 100). */
  maxDivergenceSamples?: number;
  /** Optional IDs evicted from legacy RAM by history.rotate but intentionally retained in Spine. */
  retainedHistoricalIds?: Partial<Record<SpineCollection, ReadonlySet<string>>>;
};

/**
 * Deterministic deep-sorted canonical JSON stringifier (strips undefined object properties).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

export function canonicalRecordHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function mergeMetadata(
  current: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!patch) return current;
  return { ...(current ?? {}), ...patch };
}

function extractLeaseUntil(endpoint: AgentEndpoint): number | null {
  const meta = endpoint.metadata as Record<string, unknown> | undefined;
  const raw = meta?.leaseUntil ?? meta?.expiresAt;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function extractEndpointCapabilities(endpoint: AgentEndpoint): string[] {
  const meta = endpoint.metadata as Record<string, unknown> | undefined;
  if (Array.isArray(meta?.capabilities)) {
    return meta.capabilities.filter((c): c is string => typeof c === "string");
  }
  return [];
}

function projectExpectedActorFields(
  actor: RuntimeActorIdentity | undefined,
  agent: AgentDefinition | undefined,
): Record<string, unknown> {
  const id = (agent ?? actor)!.id;
  const kind = (actor ?? agent)!.kind;
  const displayName = (actor ?? agent)!.displayName;
  const handle = actor?.handle ?? agent?.handle ?? null;
  const createdAt = actor?.createdAt ?? (agent as (AgentDefinition & { createdAt?: number }) | undefined)?.createdAt ?? null;
  return {
    id,
    kind,
    displayName,
    handle,
    createdAt,
    agentClass: agent?.agentClass ?? null,
    authorityNodeId: agent?.authorityNodeId ?? null,
    ownerId: agent?.ownerId ?? null,
    homeNodeId: agent?.homeNodeId ?? null,
    definitionId: agent?.definitionId ?? null,
    capabilities: agent?.capabilities ?? null,
    wakePolicy: agent?.wakePolicy ?? null,
    advertiseScope: agent?.advertiseScope ?? null,
    labels: actor?.labels ?? agent?.labels ?? null,
    metadata: actor?.metadata ?? agent?.metadata ?? null,
  };
}

function projectSpineActorFields(row: SpineRecordObject): Record<string, unknown> {
  return {
    id: row.id ?? null,
    kind: row.kind ?? null,
    displayName: row.displayName ?? null,
    handle: row.handle ?? null,
    createdAt: row.createdAt ?? null,
    agentClass: row.agentClass ?? null,
    authorityNodeId: row.authorityNodeId ?? null,
    ownerId: row.ownerId ?? null,
    homeNodeId: row.homeNodeId ?? null,
    definitionId: row.definitionId ?? null,
    capabilities: row.capabilities ?? null,
    wakePolicy: row.wakePolicy ?? null,
    advertiseScope: row.advertiseScope ?? null,
    labels: row.labels ?? null,
    metadata: row.metadata ?? null,
  };
}

function buildUnifiedActorRecord(
  actor: RuntimeActorIdentity | undefined,
  agent: AgentDefinition | undefined,
): SpineActorRecord {
  const projected = projectExpectedActorFields(actor, agent);
  const base: SpineActorRecord = {
    id: projected.id as string,
    kind: projected.kind as string,
    displayName: projected.displayName as string,
    ...(projected.handle !== null ? { handle: projected.handle as string } : {}),
    ...(projected.createdAt !== null ? { createdAt: projected.createdAt as number } : {}),
    ...(projected.agentClass !== null ? { agentClass: projected.agentClass as string } : {}),
    ...(projected.authorityNodeId !== null ? { authorityNodeId: projected.authorityNodeId as string } : {}),
    ...(projected.ownerId !== null ? { ownerId: projected.ownerId as string } : {}),
    ...(projected.homeNodeId !== null ? { homeNodeId: projected.homeNodeId as string } : {}),
    ...(projected.definitionId !== null ? { definitionId: projected.definitionId } : {}),
    ...(projected.capabilities !== null ? { capabilities: projected.capabilities } : {}),
    ...(projected.wakePolicy !== null ? { wakePolicy: projected.wakePolicy } : {}),
    ...(projected.advertiseScope !== null ? { advertiseScope: projected.advertiseScope } : {}),
    ...(projected.labels !== null ? { labels: projected.labels } : {}),
    ...(projected.metadata !== null ? { metadata: projected.metadata } : {}),
    ...(actor ? { _legacyActor: actor } : {}),
    ...(agent ? { _legacyAgent: agent } : {}),
  };
  return base;
}

/**
 * Opt-in Wave 1 shadow mirror. Implements `BrokerCommittedEntryPublisher` so the
 * legacy commit path can mirror every committed journal batch into Spine without
 * ever blocking or failing live writes.
 */
export class SpineShadowMirror implements BrokerCommittedEntryPublisher {
  private counter = 0;
  private stats: SpineShadowStats = {
    mirroredBatches: 0,
    mirroredEntries: 0,
    ignoredEntries: 0,
    errorCount: 0,
    lastSeq: 0,
    lastError: null,
  };

  constructor(
    private readonly writer: SpineWriter,
    private readonly reader: SpineReaderPool,
    private readonly options: { idemPrefix?: string } = {},
  ) {}

  getStats(): SpineShadowStats {
    return { ...this.stats };
  }

  notifyCommitted(entries: BrokerJournalEntry[]): void {
    try {
      this.mirrorEntries(entries);
    } catch (error) {
      this.stats.errorCount += 1;
      this.stats.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  mirrorEntries(entries: readonly BrokerJournalEntry[]): number {
    if (entries.length === 0) return 0;
    const prefix = this.options.idemPrefix ?? "shadow";
    const commands: SpineCommand[] = [];
    let mirrored = 0;

    // Intra-batch read-your-own-writes overlay so batched mutations (e.g.
    // agent.upsert + agent.delete or deliveries.record + delivery.status.update)
    // resolve accurately while still committing the whole batch atomically.
    const batchActors = new Map<string, SpineRecordObject | null>();
    const batchDeliveries = new Map<string, SpineDeliveryRecord | null>();
    const batchAddedEndpointsByActor = new Map<string, Set<string>>();
    const batchDeletedEndpointIds = new Set<string>();

    const readActor = (id: string): SpineRecordObject | null => {
      if (batchActors.has(id)) return batchActors.get(id)!;
      return this.reader.get("actor", id).record;
    };

    const readDelivery = (id: string): SpineDeliveryRecord | null => {
      if (batchDeliveries.has(id)) return batchDeliveries.get(id)!;
      return this.reader.get("delivery", id).record as SpineDeliveryRecord | null;
    };

    const listEndpointIdsForActor = (actorId: string): string[] => {
      const ids = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = this.reader.list("endpoint", { actorId }, { before: cursor, limit: 500 });
        for (const ep of page.items) {
          const epId = ep.id as string;
          if (!batchDeletedEndpointIds.has(epId)) ids.add(epId);
        }
        cursor = page.nextCursor;
      } while (cursor);
      const added = batchAddedEndpointsByActor.get(actorId);
      if (added) {
        for (const epId of added) {
          if (!batchDeletedEndpointIds.has(epId)) ids.add(epId);
        }
      }
      return [...ids];
    };

    for (const entry of entries) {
      const mapped = this.translateEntry(entry, prefix, {
        readActor,
        setActor: (id, rec) => batchActors.set(id, rec),
        readDelivery,
        setDelivery: (id, rec) => batchDeliveries.set(id, rec),
        trackEndpointUpsert: (actorId, epId) => {
          batchDeletedEndpointIds.delete(epId);
          let set = batchAddedEndpointsByActor.get(actorId);
          if (!set) {
            set = new Set();
            batchAddedEndpointsByActor.set(actorId, set);
          }
          set.add(epId);
        },
        trackEndpointDelete: (epId) => {
          batchDeletedEndpointIds.add(epId);
        },
        listEndpointIdsForActor,
      });
      if (mapped.length === 0) {
        this.stats.ignoredEntries += 1;
        continue;
      }
      commands.push(...mapped);
      mirrored += 1;
    }

    if (commands.length > 0) {
      const results = this.writer.commitBatch(commands);
      const last = results[results.length - 1];
      if (last) {
        this.stats.lastSeq = last.seq;
      }
    }

    this.stats.mirroredBatches += 1;
    this.stats.mirroredEntries += mirrored;
    return mirrored;
  }

  private nextIdem(prefix: string, kind: string, id: string): string {
    this.counter += 1;
    return `${prefix}:${this.counter}:${kind}:${id}`;
  }

  private translateEntry(
    entry: BrokerJournalEntry,
    prefix: string,
    overlay: {
      readActor: (id: string) => SpineRecordObject | null;
      setActor: (id: string, record: SpineRecordObject | null) => void;
      readDelivery: (id: string) => SpineDeliveryRecord | null;
      setDelivery: (id: string, record: SpineDeliveryRecord | null) => void;
      trackEndpointUpsert: (actorId: string, epId: string) => void;
      trackEndpointDelete: (epId: string) => void;
      listEndpointIdsForActor: (actorId: string) => string[];
    },
  ): SpineCommand[] {
    switch (entry.kind) {
      case "node.upsert": {
        const node = entry.node;
        const record: SpineNodeRecord = { ...node };
        return [{
          op: "node.put",
          idem: this.nextIdem(prefix, entry.kind, node.id),
          record,
        }];
      }

      case "actor.upsert": {
        const existing = overlay.readActor(entry.actor.id);
        const existingAgent = existing?._legacyAgent as AgentDefinition | undefined;
        const record = buildUnifiedActorRecord(entry.actor, existingAgent);
        overlay.setActor(entry.actor.id, record);
        return [{
          op: "actor.put",
          idem: this.nextIdem(prefix, entry.kind, entry.actor.id),
          record,
        }];
      }

      case "agent.upsert": {
        const existing = overlay.readActor(entry.agent.id);
        const existingActor = existing?._legacyActor as RuntimeActorIdentity | undefined;
        const synthesizedActor: RuntimeActorIdentity = existingActor ?? {
          id: entry.agent.id,
          kind: entry.agent.kind,
          ...(entry.agent.createdAt !== undefined ? { createdAt: entry.agent.createdAt } : {}),
          displayName: entry.agent.displayName,
          ...(entry.agent.handle !== undefined ? { handle: entry.agent.handle } : {}),
          ...(entry.agent.labels !== undefined ? { labels: entry.agent.labels } : {}),
          ...(entry.agent.metadata !== undefined ? { metadata: entry.agent.metadata } : {}),
        };
        const record = buildUnifiedActorRecord(synthesizedActor, entry.agent);
        overlay.setActor(entry.agent.id, record);
        return [{
          op: "actor.put",
          idem: this.nextIdem(prefix, entry.kind, entry.agent.id),
          record,
        }];
      }

      case "agent.delete": {
        const cmds: SpineCommand[] = [];
        const existing = overlay.readActor(entry.agentId);
        const existingActor = existing?._legacyActor as RuntimeActorIdentity | undefined;
        if (existingActor) {
          const stripped = buildUnifiedActorRecord(existingActor, undefined);
          overlay.setActor(entry.agentId, stripped);
          cmds.push({
            op: "actor.put",
            idem: this.nextIdem(prefix, entry.kind, `${entry.agentId}:strip`),
            record: stripped,
          });
        } else if (existing) {
          overlay.setActor(entry.agentId, null);
          cmds.push({
            op: "actor.del",
            idem: this.nextIdem(prefix, entry.kind, entry.agentId),
            id: entry.agentId,
          });
        }
        // Mirror legacy cascade delete of endpoints belonging to this agent.
        for (const epId of overlay.listEndpointIdsForActor(entry.agentId)) {
          overlay.trackEndpointDelete(epId);
          cmds.push({
            op: "endpoint.del",
            idem: this.nextIdem(prefix, "agent.delete.ep", epId),
            id: epId,
          });
        }
        return cmds;
      }

      case "actor.delete": {
        const existing = overlay.readActor(entry.actorId);
        const existingAgent = existing?._legacyAgent as AgentDefinition | undefined;
        if (existingAgent) {
          const stripped = buildUnifiedActorRecord(undefined, existingAgent);
          overlay.setActor(entry.actorId, stripped);
          return [{
            op: "actor.put",
            idem: this.nextIdem(prefix, entry.kind, `${entry.actorId}:strip`),
            record: stripped,
          }];
        }
        overlay.setActor(entry.actorId, null);
        return [{
          op: "actor.del",
          idem: this.nextIdem(prefix, entry.kind, entry.actorId),
          id: entry.actorId,
        }];
      }

      case "agent.endpoint.upsert": {
        const ep = entry.endpoint;
        const record: SpineEndpointRecord = {
          ...ep,
          actorId: ep.agentId,
          leaseUntil: extractLeaseUntil(ep),
          capabilities: extractEndpointCapabilities(ep),
        };
        overlay.trackEndpointUpsert(ep.agentId, ep.id);
        return [{
          op: "endpoint.put",
          idem: this.nextIdem(prefix, entry.kind, ep.id),
          record,
        }];
      }

      case "agent.endpoint.delete":
        overlay.trackEndpointDelete(entry.endpointId);
        return [{
          op: "endpoint.del",
          idem: this.nextIdem(prefix, entry.kind, entry.endpointId),
          id: entry.endpointId,
        }];

      case "conversation.upsert": {
        const conv = entry.conversation;
        const record: SpineConversationRecord = { ...conv };
        return [{
          op: "conversation.put",
          idem: this.nextIdem(prefix, entry.kind, conv.id),
          record,
        }];
      }

      case "conversation.read_cursor.upsert": {
        const cur = entry.cursor;
        const record: SpineMemberRecord = {
          ...cur,
          readSeq: cur.lastReadSeq ?? 0,
          lastReadMessageId: cur.lastReadMessageId ?? null,
          lastReadAt: cur.lastReadAt,
          updatedAt: cur.updatedAt,
        };
        return [{
          op: "member.put",
          idem: this.nextIdem(prefix, entry.kind, memberCompositeId(cur.conversationId, cur.actorId)),
          record,
        }];
      }

      case "message.record": {
        const msg = entry.message;
        const record: SpineMessageRecord = { ...msg };
        return [{
          op: "message.post",
          idem: this.nextIdem(prefix, entry.kind, msg.id),
          allowExistingId: true,
          record,
          ts: msg.createdAt,
        }];
      }

      case "invocation.record": {
        const inv: InvocationRequest = {
          ...entry.invocation,
          origin: entry.invocation.origin ?? { source: "unknown" },
        };
        const record: SpineInvocationRecord = {
          ...inv,
          targetActorId: inv.targetAgentId,
        };
        return [{
          op: "invocation.create",
          idem: this.nextIdem(prefix, entry.kind, inv.id),
          allowExistingId: true,
          record,
          ts: inv.createdAt,
        }];
      }

      case "flight.record": {
        const projected = projectFlightRecord(entry.flight);
        const nextMoveOwner = typeof projected.metadata?.nextMoveOwner === "string"
          ? projected.metadata.nextMoveOwner
          : null;
        const record: SpineFlightRecord = {
          ...projected,
          targetActorId: projected.targetAgentId,
          ...(nextMoveOwner !== null ? { nextMoveOwner } : {}),
        };
        return [{
          op: "flight.put",
          idem: this.nextIdem(prefix, entry.kind, projected.id),
          record,
        }];
      }

      case "deliveries.record": {
        return entry.deliveries.map((del) => {
          const leaseGen = typeof del.metadata?.leaseGeneration === "number"
            ? del.metadata.leaseGeneration
            : 0;
          const nextAttempt = typeof del.metadata?.nextAttemptAt === "number"
            ? del.metadata.nextAttemptAt
            : null;
          const record: SpineDeliveryRecord = {
            ...del,
            leaseGeneration: leaseGen,
            nextAttemptAt: nextAttempt,
          };
          overlay.setDelivery(del.id, record);
          return {
            op: "delivery.put" as const,
            idem: this.nextIdem(prefix, entry.kind, del.id),
            record,
          };
        });
      }

      case "delivery.status.update": {
        const current = overlay.readDelivery(entry.deliveryId);
        if (!current) return [];
        const mergedMeta = mergeMetadata(
          current.metadata as Record<string, unknown> | undefined,
          entry.metadata,
        );
        const leaseGen = typeof mergedMeta?.leaseGeneration === "number"
          ? mergedMeta.leaseGeneration
          : (current.leaseGeneration ?? 0);
        const nextAttempt = typeof mergedMeta?.nextAttemptAt === "number"
          ? mergedMeta.nextAttemptAt
          : (current.nextAttemptAt ?? null);
        const next: SpineDeliveryRecord = {
          ...current,
          status: entry.status,
          leaseOwner: entry.leaseOwner ?? undefined,
          leaseExpiresAt: entry.leaseExpiresAt ?? undefined,
          leaseGeneration: leaseGen,
          nextAttemptAt: nextAttempt,
          ...(mergedMeta !== undefined ? { metadata: mergedMeta } : {}),
        };
        overlay.setDelivery(entry.deliveryId, next);
        return [{
          op: "delivery.put",
          idem: this.nextIdem(prefix, entry.kind, entry.deliveryId),
          record: next,
        }];
      }

      default:
        return [];
    }
  }
}

/**
 * Pure legacy journal state reducer mirroring `FileBackedBrokerJournal.apply()`
 * for deterministic shadow verification and offline real-history replay.
 */
export function applyEntriesToLegacyState(
  state: {
    snapshot: RuntimeRegistrySnapshot;
    deliveries: Map<string, DeliveryIntent>;
    evictedIds?: Record<SpineCollection, Set<string>>;
  },
  entries: readonly BrokerJournalEntry[],
): void {
  for (const entry of entries) {
    switch (entry.kind) {
      case "node.upsert":
        state.snapshot.nodes[entry.node.id] = entry.node;
        break;
      case "actor.upsert":
        state.snapshot.actors[entry.actor.id] = entry.actor;
        break;
      case "agent.upsert":
        state.snapshot.agents[entry.agent.id] = entry.agent;
        if (!state.snapshot.actors[entry.agent.id]) {
          state.snapshot.actors[entry.agent.id] = {
            id: entry.agent.id,
            kind: entry.agent.kind,
            ...(entry.agent.createdAt !== undefined ? { createdAt: entry.agent.createdAt } : {}),
            displayName: entry.agent.displayName,
            ...(entry.agent.handle !== undefined ? { handle: entry.agent.handle } : {}),
            ...(entry.agent.labels !== undefined ? { labels: entry.agent.labels } : {}),
            ...(entry.agent.metadata !== undefined ? { metadata: entry.agent.metadata } : {}),
          };
        }
        break;
      case "agent.endpoint.upsert":
        state.snapshot.endpoints[entry.endpoint.id] = entry.endpoint;
        break;
      case "agent.endpoint.delete":
        delete state.snapshot.endpoints[entry.endpointId];
        break;
      case "agent.delete":
        delete state.snapshot.agents[entry.agentId];
        for (const ep of Object.values(state.snapshot.endpoints)) {
          if (ep.agentId === entry.agentId) {
            delete state.snapshot.endpoints[ep.id];
          }
        }
        break;
      case "actor.delete":
        delete state.snapshot.actors[entry.actorId];
        break;
      case "conversation.upsert":
        state.snapshot.conversations[entry.conversation.id] = entry.conversation;
        break;
      case "binding.upsert":
        state.snapshot.bindings[entry.binding.id] = entry.binding;
        break;
      case "message.record":
        state.snapshot.messages[entry.message.id] = entry.message;
        break;
      case "conversation.read_cursor.upsert":
        state.snapshot.readCursors[memberCompositeId(entry.cursor.conversationId, entry.cursor.actorId)] = entry.cursor;
        break;
      case "invocation.record":
        state.snapshot.invocations[entry.invocation.id] = {
          ...entry.invocation,
          origin: entry.invocation.origin ?? { source: "unknown" },
        };
        break;
      case "flight.record":
        state.snapshot.flights[entry.flight.id] = projectFlightRecord(entry.flight);
        break;
      case "collaboration.record":
        state.snapshot.collaborationRecords[entry.record.id] = entry.record;
        break;
      case "deliveries.record":
        for (const del of entry.deliveries) {
          state.deliveries.set(del.id, del);
        }
        break;
      case "delivery.status.update": {
        const current = state.deliveries.get(entry.deliveryId);
        if (!current) break;
        state.deliveries.set(entry.deliveryId, {
          ...current,
          status: entry.status,
          leaseOwner: entry.leaseOwner ?? undefined,
          leaseExpiresAt: entry.leaseExpiresAt ?? undefined,
          metadata: mergeMetadata(current.metadata, entry.metadata),
        });
        break;
      }
      case "history.rotate": {
        if (entry.evicted) {
          for (const id of entry.evicted.messageIds) {
            delete state.snapshot.messages[id];
            state.evictedIds?.message.add(id);
          }
          for (const id of entry.evicted.invocationIds) {
            delete state.snapshot.invocations[id];
            state.evictedIds?.invocation.add(id);
          }
          for (const id of entry.evicted.flightIds) {
            delete state.snapshot.flights[id];
            state.evictedIds?.flight.add(id);
          }
          for (const id of entry.evicted.deliveryIds) {
            state.deliveries.delete(id);
            state.evictedIds?.delivery.add(id);
          }
        }
        break;
      }
      default:
        break;
    }
  }
}

export function createEmptyLegacyReplayState(): {
  snapshot: RuntimeRegistrySnapshot;
  deliveries: Map<string, DeliveryIntent>;
  evictedIds: Record<SpineCollection, Set<string>>;
} {
  return {
    snapshot: createRuntimeRegistrySnapshot(),
    deliveries: new Map(),
    evictedIds: {
      node: new Set(),
      actor: new Set(),
      endpoint: new Set(),
      conversation: new Set(),
      member: new Set(),
      message: new Set(),
      invocation: new Set(),
      flight: new Set(),
      delivery: new Set(),
      decision: new Set(),
      grant: new Set(),
      show: new Set(),
      quota_observation: new Set(),
    },
  };
}

function drainAllPages(reader: SpineReaderPool, collection: SpineCollection): SpineRecordObject[] {
  const all: SpineRecordObject[] = [];
  let cursor: string | null = null;
  do {
    const page = reader.list(collection, {}, { before: cursor, limit: 500 });
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

function stripSpineConversationMeta(record: SpineRecordObject): Record<string, unknown> {
  const { lastSeq: _ls, lastMessageId: _lmi, lastMessageAt: _lma, messageCount: _mc, previewText: _pt, ...rest } = record;
  return rest;
}

function normalizeSpineEndpoint(record: SpineRecordObject): Record<string, unknown> {
  const { actorId: _a, leaseUntil: _l, capabilities: _c, ...rest } = record;
  return rest;
}

function normalizeSpineMember(record: SpineRecordObject): Record<string, unknown> {
  const { readSeq: _rs, ...rest } = record;
  if (rest.lastReadMessageId === null) delete rest.lastReadMessageId;
  return rest;
}

function normalizeSpineMessage(record: SpineRecordObject, reader: SpineReaderPool): Record<string, unknown> {
  const { seq: _s, bodyBytes: _bb, bodyRef, ...rest } = record;
  if (bodyRef && typeof bodyRef === "object" && (bodyRef as SpineBlobRef).refOnly && (bodyRef as SpineBlobRef).sha256) {
    const hydrated = reader.readBlob((bodyRef as SpineBlobRef).sha256!);
    return { ...rest, body: hydrated };
  }
  return rest;
}

function normalizeSpineInvocation(record: SpineRecordObject): Record<string, unknown> {
  const { targetActorId: _t, ...rest } = record;
  return rest;
}

function normalizeSpineFlight(record: SpineRecordObject): Record<string, unknown> {
  const { targetActorId: _t, generation: _g, nextMoveOwner: _n, ...rest } = record;
  return rest;
}

function normalizeSpineDelivery(record: SpineRecordObject): Record<string, unknown> {
  const { leaseGeneration: _lg, nextAttemptAt: _na, ...rest } = record;
  if (rest.leaseOwner === null) delete rest.leaseOwner;
  if (rest.leaseExpiresAt === null) delete rest.leaseExpiresAt;
  return rest;
}

function compareCollection(
  label: string,
  legacyMap: Map<string, unknown>,
  spineMap: Map<string, unknown>,
  divergences: ShadowDivergence[],
  maxSamples: number,
  retainedHistorical?: ReadonlySet<string>,
): ShadowCollectionSummary {
  let matched = 0;
  let diverged = 0;
  let retainedCount = 0;

  for (const [id, legacyVal] of legacyMap) {
    if (!spineMap.has(id)) {
      diverged += 1;
      if (divergences.length < maxSamples) {
        divergences.push({
          collection: label,
          id,
          kind: "missing_in_spine",
          legacyHash: canonicalRecordHash(legacyVal),
          legacyRecord: legacyVal,
        });
      }
      continue;
    }
    const spineVal = spineMap.get(id);
    const lHash = canonicalRecordHash(legacyVal);
    const sHash = canonicalRecordHash(spineVal);
    if (lHash === sHash) {
      matched += 1;
    } else {
      diverged += 1;
      if (divergences.length < maxSamples) {
        divergences.push({
          collection: label,
          id,
          kind: "hash_mismatch",
          legacyHash: lHash,
          spineHash: sHash,
          legacyRecord: legacyVal,
          spineRecord: spineVal,
        });
      }
    }
  }

  for (const [id, spineVal] of spineMap) {
    if (legacyMap.has(id)) continue;
    if (retainedHistorical?.has(id)) {
      retainedCount += 1;
      continue;
    }
    diverged += 1;
    if (divergences.length < maxSamples) {
      divergences.push({
        collection: label,
        id,
        kind: "extra_in_spine",
        spineHash: canonicalRecordHash(spineVal),
        spineRecord: spineVal,
      });
    }
  }

  return {
    legacy: legacyMap.size,
    spine: spineMap.size,
    matched,
    diverged,
    ...(retainedCount > 0 ? { retainedHistorical: retainedCount } : {}),
  };
}

/**
 * Canonical deterministic record-level hash comparator across all mirrored collections.
 * Reads Spine strictly through `SpineReaderPool` (never bypassing indexed queries).
 */
export function verifyShadowEquivalence(
  legacyState: LegacyShadowState,
  spineReader: SpineReaderPool,
  options: VerifyShadowOptions = {},
): ShadowVerificationReport {
  const maxSamples = options.maxDivergenceSamples ?? 100;
  const retained = options.retainedHistoricalIds;
  const divergences: ShadowDivergence[] = [];
  const counts: Record<string, ShadowCollectionSummary> = {};

  // 1. Nodes
  const legacyNodes = new Map<string, NodeDefinition>(Object.entries(legacyState.snapshot.nodes));
  const spineNodes = new Map<string, SpineRecordObject>(
    drainAllPages(spineReader, "node").map((r) => [r.id as string, r]),
  );
  counts.nodes = compareCollection("nodes", legacyNodes, spineNodes, divergences, maxSamples, retained?.node);

  // 2. Actors (compare actual reader-visible projected Spine fields, never sidecar copies)
  const actorIds = new Set([
    ...Object.keys(legacyState.snapshot.actors),
    ...Object.keys(legacyState.snapshot.agents),
  ]);
  const legacyActors = new Map<string, unknown>();
  for (const id of actorIds) {
    legacyActors.set(
      id,
      projectExpectedActorFields(legacyState.snapshot.actors[id], legacyState.snapshot.agents[id]),
    );
  }
  const spineActors = new Map<string, unknown>();
  for (const row of drainAllPages(spineReader, "actor")) {
    spineActors.set(row.id as string, projectSpineActorFields(row));
  }
  counts.actors = compareCollection("actors", legacyActors, spineActors, divergences, maxSamples, retained?.actor);

  // 3. Endpoints
  const legacyEndpoints = new Map<string, AgentEndpoint>(Object.entries(legacyState.snapshot.endpoints));
  const spineEndpoints = new Map<string, unknown>(
    drainAllPages(spineReader, "endpoint").map((r) => [r.id as string, normalizeSpineEndpoint(r)]),
  );
  counts.endpoints = compareCollection("endpoints", legacyEndpoints, spineEndpoints, divergences, maxSamples, retained?.endpoint);

  // 4. Conversations
  const legacyConversations = new Map<string, ConversationDefinition>(
    Object.entries(legacyState.snapshot.conversations),
  );
  const spineConversations = new Map<string, unknown>(
    drainAllPages(spineReader, "conversation").map((r) => [r.id as string, stripSpineConversationMeta(r)]),
  );
  counts.conversations = compareCollection(
    "conversations",
    legacyConversations,
    spineConversations,
    divergences,
    maxSamples,
    retained?.conversation,
  );

  // 5. Members (read cursors)
  const legacyMembers = new Map<string, ConversationReadCursor>();
  for (const cur of Object.values(legacyState.snapshot.readCursors)) {
    legacyMembers.set(memberCompositeId(cur.conversationId, cur.actorId), cur);
  }
  const spineMembers = new Map<string, unknown>(
    drainAllPages(spineReader, "member").map((r) => [
      memberCompositeId(r.conversationId as string, r.actorId as string),
      normalizeSpineMember(r),
    ]),
  );
  counts.members = compareCollection("members", legacyMembers, spineMembers, divergences, maxSamples, retained?.member);

  // 6. Messages (hydrates >64 KiB offloaded blobs for full bit-for-bit verification)
  const legacyMessages = new Map<string, MessageRecord>(Object.entries(legacyState.snapshot.messages));
  const spineMessages = new Map<string, unknown>(
    drainAllPages(spineReader, "message").map((r) => [r.id as string, normalizeSpineMessage(r, spineReader)]),
  );
  counts.messages = compareCollection("messages", legacyMessages, spineMessages, divergences, maxSamples, retained?.message);

  // 7. Invocations
  const legacyInvocations = new Map<string, InvocationRequest>(Object.entries(legacyState.snapshot.invocations));
  const spineInvocations = new Map<string, unknown>(
    drainAllPages(spineReader, "invocation").map((r) => [r.id as string, normalizeSpineInvocation(r)]),
  );
  counts.invocations = compareCollection(
    "invocations",
    legacyInvocations,
    spineInvocations,
    divergences,
    maxSamples,
    retained?.invocation,
  );

  // 8. Flights
  const legacyFlights = new Map<string, FlightRecord>(Object.entries(legacyState.snapshot.flights));
  const spineFlights = new Map<string, unknown>(
    drainAllPages(spineReader, "flight").map((r) => [r.id as string, normalizeSpineFlight(r)]),
  );
  counts.flights = compareCollection("flights", legacyFlights, spineFlights, divergences, maxSamples, retained?.flight);

  // 9. Deliveries
  const legacyDeliveries = new Map<string, DeliveryIntent>();
  if (legacyState.deliveries instanceof Map) {
    for (const [id, del] of legacyState.deliveries) legacyDeliveries.set(id, del);
  } else if (legacyState.deliveries) {
    for (const [id, del] of Object.entries(legacyState.deliveries)) legacyDeliveries.set(id, del);
  }
  const spineDeliveries = new Map<string, unknown>(
    drainAllPages(spineReader, "delivery").map((r) => [r.id as string, normalizeSpineDelivery(r)]),
  );
  counts.deliveries = compareCollection(
    "deliveries",
    legacyDeliveries,
    spineDeliveries,
    divergences,
    maxSamples,
    retained?.delivery,
  );

  let totalMatched = 0;
  let totalDiverged = 0;
  for (const summary of Object.values(counts)) {
    totalMatched += summary.matched;
    totalDiverged += summary.diverged;
  }

  return {
    ok: totalDiverged === 0,
    matched: totalMatched,
    divergences,
    counts,
  };
}

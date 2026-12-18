import type {
  CollaborationRecord,
  FlightRecord,
  InvocationRequest,
  LineageCompleteness,
  LineageGitObservation,
  LineageProjection,
  LineageShowEvidence,
  LineageSponsor,
  LineageSteerEntry,
  LineageTargetKind,
  LineageVerdictEntry,
  MessageRecord,
  ScoutShow,
  ScoutShowTombstone,
} from "@openscout/protocol";
import { brokerAttributionFromMetadata } from "../broker-attribution.js";

export interface LineageProjectionDeps {
  getFlight: (id: string) => FlightRecord | undefined;
  getInvocation: (id: string) => InvocationRequest | undefined;
  getWork: (id: string) => CollaborationRecord | undefined;
  listMessages: () => readonly MessageRecord[];
  getShow?: (id: string) => Promise<ScoutShow | null>;
  getShowTombstone?: (id: string) => Promise<ScoutShowTombstone | null>;
  listShowsForFlight?: (flightId: string) => Promise<readonly ScoutShow[]>;
}

function readSponsor(flight: FlightRecord | undefined): LineageSponsor | null {
  if (!flight?.metadata) return null;
  const meta = flight.metadata as Record<string, unknown>;
  const exec = meta.executionResolution as Record<string, unknown> | undefined;
  const sponsor = (exec?.sponsor ?? meta.sponsor) as Record<string, unknown> | undefined;
  if (sponsor && typeof sponsor === "object" && typeof sponsor.nodeId === "string") {
    return {
      nodeId: sponsor.nodeId,
      ...(typeof sponsor.provider === "string" ? { provider: sponsor.provider } : {}),
      ...(typeof sponsor.accountRef === "string" ? { accountRef: sponsor.accountRef } : {}),
      ...(typeof sponsor.executionMode === "string" ? { executionMode: sponsor.executionMode } : {}),
      ...(typeof sponsor.shareId === "string" ? { shareId: sponsor.shareId } : {}),
    };
  }
  const dispatchAck = meta.dispatchAck as Record<string, unknown> | undefined;
  if (typeof dispatchAck?.nodeId === "string") {
    return {
      nodeId: dispatchAck.nodeId,
      ...(typeof dispatchAck.harness === "string" ? { provider: dispatchAck.harness } : {}),
      ...(typeof dispatchAck.executionMode === "string" ? { executionMode: dispatchAck.executionMode } : {}),
    };
  }
  return null;
}

function readGitObservation(flight: FlightRecord | undefined): LineageGitObservation | null {
  if (!flight?.metadata) return null;
  const meta = flight.metadata as Record<string, unknown>;
  const baseHead = typeof meta.baseHead === "string" ? meta.baseHead : undefined;
  const endHead = typeof meta.endHead === "string" ? meta.endHead : undefined;
  const endDirty = typeof meta.endDirty === "boolean" ? meta.endDirty : undefined;
  if (!baseHead && !endHead && endDirty === undefined) return null;
  return {
    ...(baseHead ? { baseHead } : {}),
    ...(endHead ? { endHead } : {}),
    ...(endDirty !== undefined ? { endDirty } : {}),
    observedOnly: true,
  };
}

/**
 * Join-based lineage projection over existing Spine records plus immutable
 * Show tombstones and boundary provenance. Always reports explicit completeness
 * (`complete` | `evicted` | `missing`) instead of fabricating missing links.
 */
export class LineageProjectionService {
  constructor(private readonly deps: LineageProjectionDeps) {}

  async resolve(kind: LineageTargetKind, id: string): Promise<LineageProjection> {
    const missingReasons: string[] = [];
    let flight: FlightRecord | undefined;
    let invocation: InvocationRequest | undefined;
    let work: CollaborationRecord | undefined;
    let hostNodeId: string | null = null;
    const shows: LineageShowEvidence[] = [];
    let hasEvictedEvidence = false;

    if (kind === "flight") {
      flight = this.deps.getFlight(id);
      if (!flight) {
        missingReasons.push("flight_not_found");
      } else {
        invocation = this.deps.getInvocation(flight.invocationId);
        if (!invocation) missingReasons.push("invocation_missing");
      }
    } else if (kind === "work") {
      work = this.deps.getWork(id);
      if (!work) {
        missingReasons.push("work_not_found");
      } else {
        const meta = work.metadata as Record<string, unknown> | undefined;
        const flightId = typeof meta?.flightId === "string" ? meta.flightId : undefined;
        const invocationId = typeof meta?.invocationId === "string" ? meta.invocationId : undefined;
        if (flightId) flight = this.deps.getFlight(flightId);
        if (invocationId) invocation = this.deps.getInvocation(invocationId);
        if (!flight && flightId) missingReasons.push("flight_missing");
      }
    } else if (kind === "show") {
      const liveShow = this.deps.getShow ? await this.deps.getShow(id) : null;
      if (liveShow) {
        hostNodeId = liveShow.nodeId;
        shows.push({
          showId: liveShow.id,
          itemId: liveShow.itemId,
          sha256: liveShow.sha256,
          status: "live",
        });
        if (liveShow.flightId) flight = this.deps.getFlight(liveShow.flightId);
        if (liveShow.invocationId) invocation = this.deps.getInvocation(liveShow.invocationId);
        if (liveShow.flightId && !flight) missingReasons.push("flight_missing");
      } else {
        const tombstone = this.deps.getShowTombstone ? await this.deps.getShowTombstone(id) : null;
        if (tombstone) {
          hasEvictedEvidence = true;
          hostNodeId = tombstone.nodeId;
          shows.push({
            showId: tombstone.id,
            itemId: tombstone.itemId,
            sha256: tombstone.sha256,
            status: "evicted",
            evictedAt: tombstone.evictedAt,
          });
          if (tombstone.flightId) flight = this.deps.getFlight(tombstone.flightId);
          if (tombstone.invocationId) invocation = this.deps.getInvocation(tombstone.invocationId);
          if (tombstone.flightId && !flight) missingReasons.push("flight_missing");
        } else {
          missingReasons.push("show_not_found");
        }
      }
    }

    if (flight && this.deps.listShowsForFlight) {
      const linkedShows = await this.deps.listShowsForFlight(flight.id);
      for (const s of linkedShows) {
        if (!shows.some((existing) => existing.showId === s.id)) {
          shows.push({ showId: s.id, itemId: s.itemId, sha256: s.sha256, status: "live" });
        }
      }
    }

    const flightMeta = flight?.metadata as Record<string, unknown> | undefined;
    const invMeta = invocation?.metadata as Record<string, unknown> | undefined;
    const requestedBy =
      brokerAttributionFromMetadata(flightMeta) ??
      brokerAttributionFromMetadata(invMeta) ??
      null;

    const parentFlightId =
      (typeof flightMeta?.parentFlightId === "string" ? flightMeta.parentFlightId : null) ??
      (typeof invMeta?.parentFlightId === "string" ? invMeta.parentFlightId : null);

    if (!hostNodeId) {
      const dispatchAck = flightMeta?.dispatchAck as Record<string, unknown> | undefined;
      hostNodeId =
        (typeof dispatchAck?.nodeId === "string" ? dispatchAck.nodeId : null) ??
        (typeof flightMeta?.taskHomeNodeId === "string" ? flightMeta.taskHomeNodeId : null) ??
        invocation?.requesterNodeId ??
        null;
    }

    const allMessages = this.deps.listMessages();
    const steeredBy: LineageSteerEntry[] = [];
    const verdicts: LineageVerdictEntry[] = [];
    const showIds = new Set(shows.map((s) => s.showId));

    for (const msg of allMessages) {
      const meta = msg.metadata as Record<string, unknown> | undefined;
      if (!meta) continue;
      if (meta.kind === "steer" && flight && meta.flightId === flight.id) {
        const attr = brokerAttributionFromMetadata(meta);
        steeredBy.push({
          messageId: msg.id,
          actorId: attr?.actorId ?? msg.actorId,
          rootActorId: attr?.rootActorId ?? msg.actorId,
          method: typeof meta.method === "string" ? meta.method : null,
          transport: typeof meta.transport === "string" ? meta.transport : null,
          createdAt: msg.createdAt,
          ...(attr?.via ? { via: attr.via } : {}),
        });
      }
      if (meta.kind === "verdict") {
        const boundShowId = typeof meta.showId === "string" ? meta.showId : undefined;
        const boundFlightId = typeof meta.flightId === "string" ? meta.flightId : undefined;
        if ((boundShowId && showIds.has(boundShowId)) || (flight && boundFlightId === flight.id)) {
          const attr = brokerAttributionFromMetadata(meta);
          verdicts.push({
            messageId: msg.id,
            actorId: attr?.actorId ?? msg.actorId,
            status: typeof meta.verdict === "string" ? meta.verdict : "recorded",
            ...(boundShowId ? { boundShowId } : {}),
            ...(typeof meta.sha256 === "string" ? { boundSha256: meta.sha256 } : {}),
            createdAt: msg.createdAt,
            ...(attr?.via ? { via: attr.via } : {}),
          });
        }
      }
    }

    const externalSource =
      work?.kind === "work_item" ? work.externalContext?.source : undefined;
    const boardRef =
      externalSource?.adapterId === "vercel-board"
        ? {
            connectionId: externalSource.instanceId,
            taskId: externalSource.workItemId,
          }
        : undefined;

    const completeness: LineageCompleteness =
      missingReasons.length > 0 ? "missing" : hasEvictedEvidence ? "evicted" : "complete";

    return {
      kind,
      id,
      completeness,
      missingReasons,
      hostNodeId,
      flightId: flight?.id ?? null,
      parentFlightId,
      invocationId: invocation?.id ?? flight?.invocationId ?? null,
      requestedBy,
      steeredBy,
      verdicts,
      sponsoredBy: readSponsor(flight),
      gitObservation: readGitObservation(flight),
      shows,
      ...(boardRef ? { boardRef } : {}),
    };
  }
}

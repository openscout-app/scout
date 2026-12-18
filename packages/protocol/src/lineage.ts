/**
 * Evidence-backed data lineage projection contracts.
 *
 * Lineage joins existing Spine records plus minimal immutable boundary
 * provenance (never a duplicate parallel ledger) and reports honest evidence
 * completeness (`complete`, `evicted`, or `missing`).
 */

import type { ScoutAttribution, ScoutAttributionVia } from "./common.js";

export type LineageTargetKind = "flight" | "show" | "work";
export type LineageCompleteness = "complete" | "evicted" | "missing";

export interface LineageSponsor {
  nodeId: string;
  provider?: string;
  accountRef?: string;
  executionMode?: string;
  shareId?: string;
}

export interface LineageSteerEntry {
  messageId: string;
  actorId: string;
  rootActorId: string;
  method: string | null;
  transport: string | null;
  createdAt: number;
  via?: ScoutAttributionVia;
}

export interface LineageVerdictEntry {
  messageId: string;
  actorId: string;
  status: string;
  boundShowId?: string;
  boundSha256?: string;
  createdAt: number;
  via?: ScoutAttributionVia;
}

export interface LineageGitObservation {
  baseHead?: string;
  endHead?: string;
  endDirty?: boolean;
  /** Explicit honesty note: git ranges are workspace observations, not proof of tool writes. */
  observedOnly: true;
}

export interface LineageShowEvidence {
  showId: string;
  itemId: string;
  sha256: string;
  status: "live" | "evicted";
  evictedAt?: number;
}

export interface LineageProjection {
  kind: LineageTargetKind;
  id: string;
  completeness: LineageCompleteness;
  missingReasons: string[];
  hostNodeId: string | null;
  flightId: string | null;
  parentFlightId: string | null;
  invocationId: string | null;
  requestedBy: ScoutAttribution | null;
  steeredBy: LineageSteerEntry[];
  verdicts: LineageVerdictEntry[];
  sponsoredBy: LineageSponsor | null;
  gitObservation: LineageGitObservation | null;
  shows: LineageShowEvidence[];
  boardRef?: {
    connectionId?: string;
    taskId?: string;
    messageId?: string;
  };
}

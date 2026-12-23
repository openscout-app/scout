import { createHash } from "node:crypto";
import type {
  PairingPresenceState,
  PublishPairingPresenceInput,
  SubmitTogetherInput,
  SubmitTogetherResult,
} from "@openscout/protocol";
import type { SessionFollowupQueueService } from "./followup-queue.js";

export class PresenceBusError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PresenceBusError";
  }
}

export interface EphemeralPresenceBusOptions {
  /** Default TTL for each tab presence heartbeat (default: 15s). */
  defaultTtlMs?: number;
  /** Maximum concurrent tab incarnations allowed per principal (default: 4). */
  maxTabsPerPrincipal?: number;
  /** Returns current host authGeneration so stale/revoked frames are dropped. */
  currentAuthGeneration?: () => number;
  now?: () => number;
}

export interface PresenceSnapshotQuery {
  viewerPrincipalId: string;
  resourceKind: "project" | "session" | "work" | "show";
  resourceId: string;
  /**
   * Privacy filter invoked before fanout. MUST NOT write audit rows (`audit: false`).
   * Returning false hides an anchor/entry targeting a resource the viewer cannot view.
   */
  canViewResource?: (resourceKind: "project" | "session" | "work" | "show", resourceId: string) => boolean;
}

const DEFAULT_TTL_MS = 15_000;
const MAX_TTL_MS = 60_000;
const DEFAULT_MAX_TABS_PER_PRINCIPAL = 4;

/**
 * Strictly ephemeral in-memory Layer 2 pairing presence bus.
 *
 * Architectural invariants:
 * - Zero writes to Spine, BoardStoreProvider, or security audit logs (`auditRowsWritten: 0`).
 * - Enforces `tabIncarnation` + `authGeneration` fencing so expired or revoked tabs never resurrect.
 * - Caps concurrent tabs per person (default 4, evicting the stalest tab incarnation).
 * - Filters private lanes (`shared !== true`) and unviewable anchors before fanout.
 * - Supports atomic compare-and-submit (`submitTogether`) returning `409 lane_revision_stale`
 *   without clobbering any participant's lane when revisions or SHA-256 digests drift.
 */
export class EphemeralPresenceBus {
  private readonly defaultTtlMs: number;
  private readonly maxTabsPerPrincipal: number;
  private readonly currentAuthGeneration: () => number;
  private readonly now: () => number;
  /** Key: `${principalId}::${tabIncarnation}` */
  private readonly entries = new Map<string, PairingPresenceState>();
  /** Revoked `(principalId, tabIncarnation)` or `shareId` tombstones in memory (cleared on restart). */
  private readonly revokedShareIds = new Set<string>();

  constructor(options: EphemeralPresenceBusOptions = {}) {
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.maxTabsPerPrincipal = options.maxTabsPerPrincipal ?? DEFAULT_MAX_TABS_PER_PRINCIPAL;
    this.currentAuthGeneration = options.currentAuthGeneration ?? (() => 1);
    this.now = options.now ?? (() => Date.now());
  }

  private sweepExpired(ts = this.now()): void {
    const activeGen = this.currentAuthGeneration();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= ts || (entry.shareId && this.revokedShareIds.has(entry.shareId)) || (entry.shareId && entry.authGeneration < activeGen)) {
        this.entries.delete(key);
      }
    }
  }

  publish(input: PublishPairingPresenceInput): { accepted: boolean; state?: PairingPresenceState; reason?: string; auditRowsWritten: 0 } {
    const ts = this.now();
    this.sweepExpired(ts);

    const principalId = input.principalId.trim();
    const tabIncarnation = input.tabIncarnation.trim();
    const resourceId = input.resourceId.trim();
    if (!principalId || !tabIncarnation || !resourceId) {
      throw new PresenceBusError(400, "invalid_presence_state", "principalId, tabIncarnation, and resourceId are required.");
    }

    const activeGen = this.currentAuthGeneration();
    const incomingGen = input.authGeneration ?? activeGen;
    if (input.shareId && (this.revokedShareIds.has(input.shareId) || incomingGen < activeGen)) {
      return { accepted: false, reason: "auth_generation_revoked", auditRowsWritten: 0 };
    }

    const key = `${principalId}::${tabIncarnation}`;
    if (!this.entries.has(key)) {
      const samePrincipal = [...this.entries.entries()]
        .filter(([, entry]) => entry.principalId === principalId)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      while (samePrincipal.length >= this.maxTabsPerPrincipal) {
        const oldest = samePrincipal.shift();
        if (oldest) this.entries.delete(oldest[0]);
      }
    }

    const ttlMs = Math.max(1_000, Math.min(input.ttlMs ?? this.defaultTtlMs, MAX_TTL_MS));
    const lane = input.lane
      ? {
          ...input.lane,
          contentSha256: input.lane.contentSha256 || presenceLaneSha256Hex(input.lane.content),
        }
      : undefined;

    const state: PairingPresenceState = {
      principalId,
      ...(input.actorKind ? { actorKind: input.actorKind } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
      ...(input.harness ? { harness: input.harness } : {}),
      tabIncarnation,
      resourceKind: input.resourceKind,
      resourceId,
      ...(input.frameId ? { frameId: input.frameId } : {}),
      ...(input.shareId ? { shareId: input.shareId } : {}),
      authGeneration: incomingGen,
      ...(input.anchor ? { anchor: input.anchor } : {}),
      ...(input.pointer ? { pointer: input.pointer } : {}),
      ...(input.selection ? { selection: input.selection } : {}),
      ...(input.activity ? { activity: input.activity } : {}),
      ...(input.cursorChat ? { cursorChat: input.cursorChat } : {}),
      ...(input.followingPrincipalId ? { followingPrincipalId: input.followingPrincipalId } : {}),
      ...(lane ? { lane } : {}),
      updatedAt: ts,
      expiresAt: ts + ttlMs,
    };

    this.entries.set(key, state);
    return { accepted: true, state, auditRowsWritten: 0 };
  }

  revokeShare(shareId: string): number {
    this.revokedShareIds.add(shareId);
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.shareId === shareId) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  onAuthGenerationChange(nextGeneration: number): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.shareId && entry.authGeneration < nextGeneration) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  snapshot(query: PresenceSnapshotQuery): {
    resourceKind: PresenceSnapshotQuery["resourceKind"];
    resourceId: string;
    authGeneration: number;
    participants: PairingPresenceState[];
    auditRowsWritten: 0;
  } {
    const ts = this.now();
    this.sweepExpired(ts);

    const canView = query.canViewResource ?? (() => true);
    const participants: PairingPresenceState[] = [];

    for (const entry of this.entries.values()) {
      if (entry.resourceKind !== query.resourceKind || entry.resourceId !== query.resourceId) {
        continue;
      }
      if (!canView(entry.resourceKind, entry.resourceId)) {
        continue;
      }
      const isSelf = entry.principalId === query.viewerPrincipalId;
      // Drop anchors targeting a different resource the viewer cannot view.
      const anchor =
        entry.anchor && (entry.anchor.resourceId === query.resourceId || canView(entry.resourceKind, entry.anchor.resourceId))
          ? entry.anchor
          : undefined;
      // Private lanes never leave the author's tab to other viewers.
      const lane = entry.lane && (entry.lane.shared || isSelf) ? entry.lane : undefined;

      participants.push({
        ...entry,
        ...(anchor ? { anchor } : { anchor: undefined }),
        ...(lane ? { lane } : { lane: undefined }),
      });
    }

    participants.sort((a, b) => a.principalId.localeCompare(b.principalId) || a.tabIncarnation.localeCompare(b.tabIncarnation));

    return {
      resourceKind: query.resourceKind,
      resourceId: query.resourceId,
      authGeneration: this.currentAuthGeneration(),
      participants,
      auditRowsWritten: 0,
    };
  }

  /**
   * Owner-runtime atomic compare-and-submit over consenting shared lanes.
   * Rejects with `409 lane_revision_stale` if any lane's live revision or SHA-256
   * content digest differs, without modifying any participant's draft lane.
   */
  submitTogether(
    input: SubmitTogetherInput,
    followupQueue: SessionFollowupQueueService,
    actorId: string,
  ): SubmitTogetherResult {
    this.sweepExpired();
    if (!Array.isArray(input.lanes) || input.lanes.length === 0) {
      throw new PresenceBusError(400, "lanes_required", "Provide at least one consenting shared lane.");
    }

    const resolved: Array<{
      actorId: string;
      laneId: string;
      revision: number;
      content: string;
      contentSha256: string;
      shareId?: string;
    }> = [];

    for (const ref of input.lanes) {
      const matching = [...this.entries.values()].find(
        (entry) =>
          entry.principalId === ref.actorId &&
          entry.resourceKind === input.resourceKind &&
          entry.resourceId === input.resourceId &&
          entry.lane?.shared === true &&
          entry.lane.laneId === ref.laneId,
      );

      if (!matching?.lane) {
        throw new PresenceBusError(
          409,
          "lane_revision_stale",
          `Shared lane ${ref.laneId} for ${ref.actorId} is no longer active or shared.`,
          { staleActorId: ref.actorId, staleLaneId: ref.laneId },
        );
      }

      if (matching.lane.revision !== ref.revision || matching.lane.contentSha256 !== ref.contentSha256) {
        throw new PresenceBusError(
          409,
          "lane_revision_stale",
          `Shared lane ${ref.laneId} changed (expected rev ${ref.revision}, live rev ${matching.lane.revision}).`,
          {
            staleActorId: ref.actorId,
            staleLaneId: ref.laneId,
            expectedRevision: ref.revision,
            liveRevision: matching.lane.revision,
          },
        );
      }

      resolved.push({
        actorId: ref.actorId,
        laneId: ref.laneId,
        revision: matching.lane.revision,
        content: matching.lane.content.trim(),
        contentSha256: matching.lane.contentSha256,
        shareId: matching.shareId,
      });
    }

    const combinedBody = resolved
      .map((lane) => `[${lane.actorId}] ${lane.content}`)
      .join("\n\n");

    const { item } = followupQueue.enqueue({
      sessionId: input.sessionId,
      hostNodeId: input.hostNodeId,
      requestId: input.requestId,
      body: combinedBody,
      actorId,
      shareId: resolved.find((lane) => lane.shareId)?.shareId,
    });

    return {
      ok: true,
      requestId: input.requestId,
      sessionId: input.sessionId,
      queued: item,
      mergedLanes: resolved.map(({ actorId: a, laneId, revision, contentSha256 }) => ({
        actorId: a,
        laneId,
        revision,
        contentSha256,
      })),
    };
  }
}

export function presenceLaneSha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

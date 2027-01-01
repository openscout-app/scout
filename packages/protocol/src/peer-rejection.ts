import { SCOUT_BUILD_DRIFTS, readScoutNodeBuild, type ScoutBuildDrift, type ScoutNodeBuild } from "./node-build.js";

/**
 * Why another machine's runtime refused a request, as this machine records it.
 * It is written to `metadata.peerRejection` on the failed delivery, its attempt
 * and the failed flight, so a client can say whose problem it is.
 */

/**
 * Who can act on the refusal: the caller (`caller_input`), the link or trust
 * between the two machines (`scout_transport`), or whoever updates the machine
 * that is behind (`scout_version`).
 */
export const PEER_REJECTION_ORIGINS = ["caller_input", "scout_transport", "scout_version"] as const;
export type PeerRejectionOrigin = (typeof PEER_REJECTION_ORIGINS)[number];

export interface PeerRejectionRecord {
  /** HTTP status the peer answered with. */
  status: number;
  /** The peer's own error code, when it sent one. */
  code?: string;
  /** The peer's own message: redacted, one line and bounded. */
  detail?: string;
  errorOrigin: PeerRejectionOrigin;
  /** Whether the same request may succeed later without a change. */
  retryable: boolean;
  localBuild: ScoutNodeBuild;
  peerBuild: ScoutNodeBuild;
  drift: ScoutBuildDrift;
  /** True only when both builds are known and differ. */
  versionMismatch: boolean;
  /** What to do about it, in one sentence. */
  next?: string;
}

/** Starts the error of a flight that a peer refused. */
export const PEER_REJECTION_ERROR_PREFIX = "peer broker rejected invocation:";

/** The refusal recorded on a flight or delivery, or null when there is none. */
export function readPeerRejection(metadata: Record<string, unknown> | null | undefined): PeerRejectionRecord | null {
  const value = metadata?.peerRejection;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const errorOrigin = PEER_REJECTION_ORIGINS.find((origin) => origin === input.errorOrigin);
  if (!errorOrigin || typeof input.status !== "number" || typeof input.retryable !== "boolean") return null;
  const drift = SCOUT_BUILD_DRIFTS.find((candidate) => candidate === input.drift) ?? "unknown";
  return {
    status: input.status,
    ...(typeof input.code === "string" ? { code: input.code } : {}),
    ...(typeof input.detail === "string" ? { detail: input.detail } : {}),
    errorOrigin,
    retryable: input.retryable,
    localBuild: readScoutNodeBuild(input.localBuild),
    peerBuild: readScoutNodeBuild(input.peerBuild),
    drift,
    versionMismatch: input.versionMismatch === true,
    ...(typeof input.next === "string" ? { next: input.next } : {}),
  };
}

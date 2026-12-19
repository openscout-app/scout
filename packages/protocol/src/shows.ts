export const SHOW_AUDIENCES = ["pair", "review", "social"] as const;
export type ShowAudience = (typeof SHOW_AUDIENCES)[number];

/** Media type for an inline `scout.checkpoint/v1` exhibit stored in ScoutShow. */
export const CHECKPOINT_SHOW_MEDIA_TYPE = "application/vnd.openscout.checkpoint+json" as const;

export interface ScoutShowRevision {
  /** Full Git commit OID when the show was captured inside a Git worktree. */
  head: string;
  /** True when the worktree had tracked or untracked changes at capture time. */
  dirty: boolean;
}

/** Immutable, runtime-owned snapshots selected by an agent, not conversation attachments. */
export interface ScoutShow {
  id: string;
  itemId: string;
  supersedes?: string;
  agentId: string;
  sessionId?: string;
  /** Optional runtime-verified flight that produced this Show. */
  flightId?: string;
  /** Optional runtime-verified invocation that produced this Show. */
  invocationId?: string;
  harness?: string;
  nodeId: string;
  projectRoot: string;
  worktree: string;
  branch?: string;
  /** Git revision active when the show was captured inside a Git worktree. */
  revision?: ScoutShowRevision;
  sourcePath: string;
  kind: "image" | "video" | "document" | "other";
  mediaType: string;
  byteSize: number;
  sha256: string;
  title?: string;
  caption?: string;
  questions?: string[];
  audience?: ShowAudience;
  packetId?: string;
  packetIndex?: number;
  /**
   * The caller's idempotency key for `POST /v1/shows`, scoped to `agentId`.
   * Repeating it returns this show and copies nothing.
   */
  requestId?: string;
  /** Absolute request path before symlink resolution; used only for idempotent retries. */
  requestPath?: string;
  createdAt: number;
}

export interface ScoutShowDetailResponse {
  show: ScoutShow;
  revisions: ScoutShow[];
  packet: ScoutShow[];
  url: string;
  /** List visibility of this publication, absent on older runtimes. Not part of the snapshot. */
  removed?: boolean;
}

/** Preview or receipt for one local Show publication, addressed by any retained member. */
export interface ScoutShowVisibilityResult {
  id: string;
  removed: boolean;
  /** Number of retained snapshots in this publication. */
  count: number;
  /** For a preview, whether applying the request would change visibility. */
  changed: boolean;
  dryRun: boolean;
}

/**
 * Immutable provenance tombstone retained after a superseded Show payload is
 * evicted so lineage and review verdicts remain verifiable (`evicted` state).
 */
export interface ScoutShowTombstone {
  id: string;
  itemId: string;
  sha256: string;
  agentId: string;
  sessionId?: string;
  flightId?: string;
  invocationId?: string;
  nodeId: string;
  createdAt: number;
  evictedAt: number;
}

/**
 * Redacted single-revision Show view safe for scoped Share callers:
 * omits absolute host paths (`projectRoot`, `worktree`, `sourcePath`, `requestPath`),
 * sibling packet files, and prior revisions.
 */
export interface RedactedScoutShow {
  id: string;
  itemId: string;
  sha256: string;
  agentId: string;
  sessionId?: string;
  flightId?: string;
  invocationId?: string;
  harness?: string;
  nodeId: string;
  branch?: string;
  revision?: ScoutShowRevision;
  relativePath: string;
  kind: ScoutShow["kind"];
  mediaType: string;
  byteSize: number;
  title?: string;
  caption?: string;
  questions?: string[];
  audience?: ShowAudience;
  createdAt: number;
}

export const SHOW_LIMITS = {
  fileBytes: 128 * 1024 * 1024,
  storeBytes: 1024 * 1024 * 1024,
  records: 10_000,
  titleCharacters: 200,
  captionCharacters: 4000,
  questionCharacters: 400,
  maxQuestions: 8,
  maxPacketFiles: 12,
  inlineManifestBytes: 256 * 1024,
  requestIdCharacters: 256,
} as const;

/** A show's `id`: one fixed render. */
export const SHOW_ID_PATTERN = /^[a-f0-9-]{36}$/;
/** A show's `itemId`: one page across its renders. */
export const SHOW_ITEM_ID_PATTERN = /^[a-f0-9]{64}$/;

export const DEFAULT_SCOUT_SHOW_WEB_ORIGIN = "http://127.0.0.1:43120";

/** Canonical discussion URL for a shown item or packet on Scout Web. */
export function buildShowUrl(id: string, webOrigin?: string | null): string {
  const base = (webOrigin?.trim() || DEFAULT_SCOUT_SHOW_WEB_ORIGIN).replace(/\/+$/, "");
  return `${base}/show/${encodeURIComponent(id)}`;
}

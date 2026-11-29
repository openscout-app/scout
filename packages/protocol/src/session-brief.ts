import type { HostReadAvailability, ObservedSessionIdentity, ObservedSessionLink } from "./observed-sessions.js";
import type { ObservedSessionMaterialFile } from "./session-materials.js";

/**
 * Live session briefs: deterministic, read-only, non-interrupting reads of an
 * observed harness session. Nothing here asks the session anything; every
 * field comes from its transcript (bounded head + tail), its process state and
 * its git worktree. See docs/specs/live-session-briefs-and-roles.md.
 */

export const OBSERVED_SESSION_BRIEF_SCHEMA = "scout.session-brief/v1" as const;
export const OBSERVED_SESSION_RADAR_SCHEMA = "scout.session-radar/v1" as const;

/** Upper bounds every producer must enforce before a brief leaves the host. */
export const OBSERVED_SESSION_BRIEF_LIMITS = {
  /** Max characters of `goal` after redaction. */
  goalChars: 280,
  /** Max characters of `latestIntent` after redaction. */
  intentChars: 420,
  /** Max characters of a radar `headline`. */
  headlineChars: 140,
  /** Max characters of an action `target`. */
  targetChars: 120,
  recentActions: 8,
  touchedFiles: 30,
  blockers: 5,
  /** Max characters of one blocker line. */
  blockerChars: 240,
  dirtyFiles: 20,
} as const;

export type ObservedSessionActivityState = "working" | "waiting_for_approval" | "idle" | "errored" | "unknown";

export type ObservedSessionActivity = {
  state: ObservedSessionActivityState;
  /** Epoch ms of the newest transcript record; null when unreadable. */
  lastActivityAt: number | null;
  /** Seconds between `lastActivityAt` and the scan; null when unknown. */
  ageSeconds: number | null;
  /** Tool name of an unfinished tool call, when one is open. */
  activeTool: string | null;
};

/** One step the session took. Carries the call, never its output: no stdout, stderr or file bodies. */
export type ObservedSessionActionSummary = {
  kind: "command" | "file_change" | "tool_call" | "subagent" | "other";
  tool: string;
  /** Redacted, bounded command line, path or subject; null when none applies. */
  target: string | null;
  status: "running" | "completed" | "failed";
  at: number | null;
};

export type ObservedSessionWorkspaceFootprint = {
  /** False when cwd is missing, not a git worktree, or git could not be read. */
  available: boolean;
  repoRoot: string | null;
  repoName: string | null;
  branch: string | null;
  headCommit: string | null;
  /** Worktree-relative paths, bounded by `OBSERVED_SESSION_BRIEF_LIMITS.dirtyFiles`. */
  dirtyFiles: string[];
  /** Full count of changed paths, including any beyond `dirtyFiles`. */
  changedCount: number;
  ahead: number | null;
  behind: number | null;
};

export type ObservedSessionBriefCoverage = {
  /** Transcript bytes actually read (head + tail), not the file size. */
  transcriptBytes: number;
  /** True when the middle of a large transcript was skipped. */
  headTailTruncated: boolean;
  gitAvailable: boolean;
  /** Always true: every free-text field passed secret redaction. */
  redacted: true;
  scannedAt: number;
};

export type ObservedSessionBrief = {
  schema: typeof OBSERVED_SESSION_BRIEF_SCHEMA;
  identity: ObservedSessionIdentity;
  links: ObservedSessionLink[];
  title: string | null;
  cwd: string | null;
  activity: ObservedSessionActivity;
  workspace: ObservedSessionWorkspaceFootprint;
  /** The first operator ask in the transcript; redacted and bounded. */
  goal: string | null;
  /** The newest operator ask or agent statement of intent; redacted and bounded. */
  latestIntent: string | null;
  /** Newest last, at most `OBSERVED_SESSION_BRIEF_LIMITS.recentActions`. */
  recentActions: ObservedSessionActionSummary[];
  /** Top files by touches, at most `OBSERVED_SESSION_BRIEF_LIMITS.touchedFiles`. */
  touchedFiles: ObservedSessionMaterialFile[];
  /** Pending approvals and failed steps, redacted; empty when nothing blocks. */
  blockers: string[];
  coverage: ObservedSessionBriefCoverage;
};

export type ObservedSessionRadarRow = {
  identity: ObservedSessionIdentity;
  links: ObservedSessionLink[];
  title: string | null;
  cwd: string | null;
  repoName: string | null;
  branch: string | null;
  activity: ObservedSessionActivity;
  /** One redacted line: latest intent, else goal, else title. */
  headline: string | null;
  changedFileCount: number;
  hasBlocker: boolean;
};

export type ObservedSessionRadar = {
  schema: typeof OBSERVED_SESSION_RADAR_SCHEMA;
  nodeId: string;
  scannedAt: number | null;
  availability: HostReadAvailability;
  /** Sessions that matched the filter before the limit was applied. */
  totalMatched: number;
  truncated: boolean;
  sessions: ObservedSessionRadarRow[];
};

/** What `watch` waits for: the session went idle, its brief changed, or it became blocked. */
export type ObservedSessionWatchCondition = "idle" | "changed" | "blocked";

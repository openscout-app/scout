import type { HostReadAvailability, ObservedSessionIdentity, ObservedSessionLink, ObservedSessionSource } from "./observed-sessions.js";
import type { ObservedSessionMaterialFile } from "./session-materials.js";

/**
 * Live session briefs: deterministic, read-only, non-interrupting reads of an
 * observed harness session. Nothing here asks the session anything; every
 * field comes from its transcript (bounded head + tail), its process state and
 * its git worktree. See docs/specs/live-session-briefs-and-roles.md.
 */

export const OBSERVED_SESSION_BRIEF_SCHEMA = "scout.session-brief/v1" as const;
export const OBSERVED_SESSION_RADAR_SCHEMA = "scout.session-radar/v1" as const;
export const OBSERVED_SESSION_FLEET_RADAR_SCHEMA = "scout.session-fleet-radar/v1" as const;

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
  /** Max characters of a model identifier after redaction. */
  modelChars: 96,
  dirtyFiles: 20,
  /** Max worktree-relative file paths carried per radar row. */
  radarFiles: 8,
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
  /**
   * Set when the harness scan no longer lists this session as current (for
   * example, a Codex session idle past the scan window). The brief was still
   * read from the transcript file.
   */
  sourceStale?: true;
};

export type ObservedSessionBrief = {
  schema: typeof OBSERVED_SESSION_BRIEF_SCHEMA;
  identity: ObservedSessionIdentity;
  links: ObservedSessionLink[];
  title: string | null;
  cwd: string | null;
  /** Latest model identifier recorded in the transcript, redacted and bounded. Absent on older runtimes. */
  model?: string | null;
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

/** Point-in-time input route. Absent for unobserved transports and older hosts. */
export type ObservedSessionDelivery = {
  via: "claude-channel" | "claude-attach" | null;
  state: "idle" | "busy" | "blocked" | "unknown" | "conflict" | "unavailable";
};

export type ObservedSessionRadarRow = {
  delivery?: ObservedSessionDelivery;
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
  /** First operator ask in the transcript; redacted and bounded. Absent on older runtimes. */
  goal?: string | null;
  /** Redacted pending approvals, questions, and failed steps. Absent on older runtimes. */
  blockers?: string[];
  /** Redacted, bounded worktree-relative paths edited, dirty, or read. Absent on older runtimes. */
  files?: string[];
  /** Parent harness session id when this row is a child subagent. */
  parentSessionId?: string | null;
  /** Harness-owned child worker id when this row is a subagent. */
  subagentId?: string | null;
  /** Observed harness-assigned child nickname, redacted and bounded. */
  agentNickname?: string | null;
  /** Latest model identifier recorded in the transcript, redacted and bounded. Absent on older runtimes. */
  model?: string | null;
};

export type ObservedSessionRadar = {
  schema: typeof OBSERVED_SESSION_RADAR_SCHEMA;
  nodeId: string;
  scannedAt: number | null;
  availability: HostReadAvailability;
  /** Per-harness discovery availability from the host cache, so `partial` names what is missing. */
  sources?: ObservedSessionSource[];
  /** Sessions that matched the filter before the limit was applied. */
  totalMatched: number;
  truncated: boolean;
  sessions: ObservedSessionRadarRow[];
};

export type ObservedSessionFleetSession = {
  delivery?: ObservedSessionDelivery;
  /** Machine name `--on` / MCP `on` accepts. */
  host: string;
  local: boolean;
  identity: ObservedSessionIdentity;
  links: ObservedSessionLink[];
  /** Readable label: unique linked agent id, else child nickname, else nativeSessionId. */
  handle: string;
  title: string | null;
  cwd: string | null;
  repoName: string | null;
  branch: string | null;
  activity: ObservedSessionActivity;
  goal: string | null;
  headline: string | null;
  files: string[];
  changedFileCount: number;
  hasBlocker: boolean;
  blockers: string[];
  /** Exact pending approval or question when waiting on the operator; null otherwise. */
  approval: string | null;
  parentSessionId: string | null;
  subagentId: string | null;
  agentNickname: string | null;
  /** Latest model identifier recorded in the transcript, redacted and bounded. Absent on older runtimes. */
  model?: string | null;
};

export type ObservedSessionFleetParentRef = {
  host: string;
  local: boolean;
  nodeId: string;
  harness: string;
  nativeSessionId: string;
  handle: string;
  state: ObservedSessionActivityState | "unseen";
  title: string | null;
  repoName: string | null;
  branch: string | null;
};

export type ObservedSessionFleetFinishedGroup = {
  /** Finished parent session, or null when only its child subagents finished. */
  session: ObservedSessionFleetSession | null;
  /** Parent reference when `session` is null (parent is still active or outside the scan window). */
  parent: ObservedSessionFleetParentRef | null;
  /** Recently finished child subagents belonging to this parent, newest first. */
  subagents: ObservedSessionFleetSession[];
};

export type ObservedSessionFleetCantSeeKind =
  | "unreachable"
  | "refused"
  | "partial"
  | "not_scanned"
  | "unavailable"
  | "truncated";

export type ObservedSessionFleetCantSee = {
  host: string;
  nodeId: string;
  local: boolean;
  kind: ObservedSessionFleetCantSeeKind;
  why: string;
  /** Concrete missing parts when partial or truncated (missing harness sources or omitted rows). */
  missing?: string[];
  fix: string;
  fixOn: "this machine" | "that machine";
  /** A second command, run on the other machine after `fix`. */
  then?: string;
};

export type ObservedSessionFleetMachineSummary = {
  host: string;
  nodeId: string;
  local: boolean;
  status: "ok" | "partial" | "unavailable";
  availability: HostReadAvailability | null;
  scannedAt: number | null;
  returned: number;
  totalMatched: number;
  truncated: boolean;
};

/**
 * One-call live cross-machine session scan (`scout radar --all-hosts`, MCP
 * `session_radar` with `allHosts: true`). Computed live with a short limit per
 * machine; never stored and never summarized by a model.
 */
export type ObservedSessionFleetRadar = {
  schema: typeof OBSERVED_SESSION_FLEET_RADAR_SCHEMA;
  scannedAt: number;
  perMachineLimit: number;
  machines: ObservedSessionFleetMachineSummary[];
  waitingOnOperator: ObservedSessionFleetSession[];
  workingNow: ObservedSessionFleetSession[];
  recentlyFinished: ObservedSessionFleetFinishedGroup[];
  cantSee: ObservedSessionFleetCantSee[];
};

/** What `watch` waits for: the session went idle, its brief changed, or it became blocked. */
export type ObservedSessionWatchCondition = "idle" | "changed" | "blocked";

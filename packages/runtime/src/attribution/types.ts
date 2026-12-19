import type { ObservedSessionActivityState, ObservedSessionLink } from "@openscout/protocol";

export const SESSION_ATTRIBUTION_SCHEMA_VERSION = 1;

export const SESSION_ATTRIBUTION_LIMITS = {
  maxSessions: 2_000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
  maxMilestones: 16,
  maxPaths: 64,
  maxRepos: 16,
  maxCommands: 12,
  maxBlockers: 5,
  milestoneChars: 240,
  commandChars: 140,
  titleChars: 240,
  goalChars: 280,
  intentChars: 420,
  modelChars: 96,
  nicknameChars: 64,
  blockerChars: 240,
  fullReadMaxBytes: 512 * 1024,
  headReadBytes: 64 * 1024,
  tailReadBytes: 256 * 1024,
  incrementalDeltaMaxBytes: 256 * 1024,
} as const;

export type SessionAttributionMilestoneKind = "user" | "assistant" | "subagent" | "error";

export type SessionAttributionMilestone = {
  kind: SessionAttributionMilestoneKind;
  text: string;
  at: number | null;
};

export type SessionAttributionPath = {
  /** Home-folded or cwd-relative path; never contains secrets or control chars. */
  path: string;
  /** Repo/worktree basename when determinable (including sibling repos outside cwd). */
  repo: string | null;
  state: "read" | "modified";
  touches: number;
  lastTouchedAt: number | null;
};

export type SessionAttributionRecord = {
  sessionKey: string;
  nodeId: string;
  harness: string;
  nativeSessionId: string;
  parentSessionId: string | null;
  subagentId: string | null;
  agentNickname: string | null;
  model: string | null;
  title: string | null;
  links: ObservedSessionLink[];
  cwd: string | null;
  repoName: string | null;
  branch: string | null;
  headCommit: string | null;
  touchedRepos: string[];
  touchedPaths: SessionAttributionPath[];
  goal: string | null;
  latestIntent: string | null;
  milestones: SessionAttributionMilestone[];
  commands: string[];
  blockers: string[];
  activityState: ObservedSessionActivityState;
  lastActivityAt: number | null;
  transcriptPath: string;
  mtimeMs: number;
  sizeBytes: number;
  lastByteOffset: number;
  headTailTruncated: boolean;
  updatedAt: number;
};

export type SessionAttributionField = "identity" | "workspace" | "paths" | "summary" | "milestones";

export type SessionAttributionSearchInput = {
  query?: string;
  model?: string;
  harness?: string;
  project?: string;
  nodeId?: string;
  activeOnly?: boolean;
  maxAgeMs?: number;
  limit?: number;
  now?: number;
};

export type SessionAttributionHit = {
  record: SessionAttributionRecord;
  score: number;
  matchedFields: SessionAttributionField[];
  matchedTerms: string[];
  snippet: string | null;
};

export type SessionAttributionSyncStats = {
  checked: number;
  cacheHits: number;
  incrementalUpdates: number;
  fullExtracts: number;
  failed: number;
};

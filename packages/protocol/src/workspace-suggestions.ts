/**
 * Workspace suggestion appliance contracts.
 *
 * Inbound allowlisted messages (Gmail, Google Chat) are reduced to bounded
 * plain text and turned into inert, display-only suggestions. v0.1 carries
 * zero execution authority: cards expose copy, open-original, 1-line steer,
 * and dismiss — never send, never install-routine, never auto-handoff.
 */

export const WORKSPACE_SUGGESTION_SOURCES = ["gmail", "google-chat"] as const;
export type WorkspaceSource = (typeof WORKSPACE_SUGGESTION_SOURCES)[number];

export const WORKSPACE_SUGGESTION_KINDS = [
  "reply_draft",
  "agent_mapping",
  "routine_idea",
  "ignore",
] as const;
export type WorkspaceSuggestionKind = (typeof WORKSPACE_SUGGESTION_KINDS)[number];

export const WORKSPACE_SUGGESTION_ENGINES = [
  "vercel-gateway-zdr",
  "cf-workers-ai",
  "local-subscription",
] as const;
export type WorkspaceSuggestionEngineId = (typeof WORKSPACE_SUGGESTION_ENGINES)[number];

export const WORKSPACE_SUGGESTION_STATUSES = [
  "open",
  "dismissed",
  "copied",
  "superseded",
] as const;
export type WorkspaceSuggestionStatus = (typeof WORKSPACE_SUGGESTION_STATUSES)[number];

export const WORKSPACE_JEV_CATEGORIES = [
  "bug",
  "question",
  "scheduling",
  "fyi",
  "noise",
] as const;
export type WorkspaceJevCategory = (typeof WORKSPACE_JEV_CATEGORIES)[number];

export const WORKSPACE_SUGGESTION_LIMITS = {
  minPollIntervalMs: 60_000,
  defaultPollIntervalMs: 180_000,
  minDailyItemCap: 1,
  defaultDailyItemCap: 50,
  maxDailyItemCap: 500,
  maxMimeResponseBytes: 1_000_000,
  maxMimeDepth: 8,
  maxMimeParts: 64,
  maxPlainTextBytes: 24_000,
  maxSubjectChars: 160,
  maxTitleChars: 80,
  maxSuggestionTextChars: 1_500,
  maxSteeringNoteChars: 400,
  maxLaneCount: 12,
  maxLaneContextBytes: 128_000,
  maxLaneFileBytes: 32_768,
  maxJustBashSteps: 5,
  defaultTimeoutMs: 30_000,
} as const;

export interface WorkspaceLaneJustBashContext {
  projectRoot: string;
  includeGlobs: string[];
  maxTotalBytes?: number;
  includeGitLogCount?: number;
}

export interface WorkspaceLane {
  id: string;
  displayName: string;
  justBashContext?: WorkspaceLaneJustBashContext;
}

export type WorkspaceAllowRule =
  | {
      id: string;
      enabled: boolean;
      source: "gmail";
      accountId: string;
      labelIds?: string[];
      /** Address selector only; does not by itself prove cryptographic sender authentication. */
      fromAddresses?: string[];
      ignoreBulkHeaders: true;
      defaultLaneId?: string;
    }
  | {
      id: string;
      enabled: boolean;
      source: "google-chat";
      accountId: string;
      /** Immutable Chat space resource IDs (e.g. "spaces/AAAA..."), never display names. */
      spaceIds: string[];
      requireMention: boolean;
      ignoreBots: true;
      defaultLaneId?: string;
    };

export interface WorkspaceWatchConfigFile {
  version: 1;
  enabled: boolean;
  pollIntervalMs: number;
  dailyItemCap: number;
  engine: WorkspaceSuggestionEngineId;
  useJevGate: boolean;
  lanes: WorkspaceLane[];
  rules: WorkspaceAllowRule[];
}

export interface ImmutableSourceProvenance {
  readonly source: WorkspaceSource;
  readonly accountId: string;
  readonly externalId: string;
  readonly threadId: string;
  readonly spaceId?: string;
  readonly fromDisplay: string;
  readonly replyToDisplay?: string;
  readonly replyToMismatch: boolean;
  readonly subjectOrSnippet: string;
  readonly receivedAt: number;
  readonly openOriginalUrl: string;
}

export interface SanitizedInboundItem {
  readonly provenance: ImmutableSourceProvenance;
  readonly plainText: string;
}

export interface InertSuggestion {
  readonly kind: WorkspaceSuggestionKind;
  readonly title: string;
  readonly text: string;
  readonly agentCategory: string | null;
}

export interface WorkspaceJevTriageSummary {
  readonly actionable: number;
  readonly riskProfile: number;
  readonly category: WorkspaceJevCategory;
  readonly suggestionKind: WorkspaceSuggestionKind | "digest";
  readonly laneId: string | null;
  readonly laneConfidence: number;
  readonly model?: string;
}

export interface WorkspaceSuggestionSteeringNote {
  readonly at: number;
  readonly note: string;
}

export interface WorkspaceSuggestionRecord {
  readonly id: string;
  readonly version: string;
  readonly contentHash: string;
  readonly status: WorkspaceSuggestionStatus;
  readonly ruleId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly provenance: ImmutableSourceProvenance;
  readonly jev?: WorkspaceJevTriageSummary;
  readonly suggestion: InertSuggestion;
  readonly engineId: WorkspaceSuggestionEngineId;
  readonly engineModel: string;
  readonly steeringNotes: readonly WorkspaceSuggestionSteeringNote[];
  readonly supersededById?: string;
  readonly plainTextExcerpt: string;
}

export interface WorkspaceSuggestionStatusSummary {
  readonly enabled: boolean;
  readonly engine: WorkspaceSuggestionEngineId;
  readonly useJevGate: boolean;
  readonly dailyCount: number;
  readonly dailyItemCap: number;
  readonly openCount: number;
  readonly ruleCount: number;
  readonly laneCount: number;
  readonly lastIngestAt: number | null;
  readonly lastError: string | null;
}

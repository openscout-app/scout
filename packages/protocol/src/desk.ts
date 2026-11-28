export type DeskCalloutTone = "warm" | "atc" | "info" | "alert";

export type DeskExpandZone = "decisions" | "search";

export interface DeskCalloutAction {
  label: string;
  sessionId?: string;
  url?: string;
  expandZone?: DeskExpandZone;
}

export interface DeskCallout {
  /** Idempotent identifier (defaults to `<source>:callout`). */
  id: string;
  /** Routine or producer identifier (e.g. `morning-coach`). */
  source: string;
  /** Short single-line note (<= 140 characters). */
  text: string;
  tone: DeskCalloutTone;
  createdAt: number;
  expiresAt: number;
  /** Honor spoken audio only when the Desk radio toggle is explicitly on. */
  speak?: boolean;
  action?: DeskCalloutAction;
}

export interface DeskLooseEnd {
  /** Stable idempotent key (e.g. `github:org/repo#123`). */
  key: string;
  /** Routine or producer identifier (e.g. `github-watcher`). */
  source: string;
  /** Concise title (<= 120 characters). */
  title: string;
  subtitle?: string;
  project?: string;
  at: number;
  url?: string;
  sessionId?: string;
  cleared?: boolean;
}

export interface DeskStateSnapshot {
  callouts: DeskCallout[];
  looseEnds: DeskLooseEnd[];
  updatedAt: number;
}

export const DESK_CONDUIT_LIMITS = {
  maxCallouts: 32,
  maxLooseEnds: 120,
  maxCalloutTextChars: 140,
  maxLooseEndTitleChars: 120,
  maxSubtitleChars: 160,
  defaultCalloutTtlMs: 15 * 60_000,
  minCalloutTtlMs: 10_000,
  maxCalloutTtlMs: 24 * 60 * 60_000,
} as const;

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DESK_CONDUIT_LIMITS,
  type DeskCallout,
  type DeskCalloutAction,
  type DeskCalloutTone,
  type DeskLooseEnd,
  type DeskStateSnapshot,
} from "@openscout/protocol";

const VALID_TONES = new Set<DeskCalloutTone>(["warm", "atc", "info", "alert"]);

export class DeskStoreError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface PublishDeskCalloutInput {
  id?: string;
  source?: string;
  text: string;
  tone?: DeskCalloutTone;
  ttlMs?: number;
  speak?: boolean;
  action?: DeskCalloutAction;
}

export interface ClearDeskCalloutInput {
  id?: string;
  source?: string;
}

export interface UpsertDeskLooseEndInput {
  key: string;
  source?: string;
  title?: string;
  subtitle?: string;
  project?: string;
  at?: number;
  url?: string;
  sessionId?: string;
  cleared?: boolean;
}

interface PersistedDeskState {
  version: 1;
  updatedAt: number;
  callouts: DeskCallout[];
  looseEnds: DeskLooseEnd[];
}

function clampSingleLine(value: string, maxChars: number): string {
  const single = value.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function optionalTrimmed(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

function sanitizeAction(action: DeskCalloutAction | undefined): DeskCalloutAction | undefined {
  if (!action || typeof action !== "object") return undefined;
  const label = optionalTrimmed(action.label, 32);
  if (!label) return undefined;
  const sessionId = optionalTrimmed(action.sessionId, 200);
  const url = optionalTrimmed(action.url, 1024);
  const expandZone = action.expandZone === "decisions" || action.expandZone === "search"
    ? action.expandZone
    : undefined;
  if (!sessionId && !url && !expandZone) return undefined;
  return {
    label,
    ...(sessionId ? { sessionId } : {}),
    ...(url ? { url } : {}),
    ...(expandZone ? { expandZone } : {}),
  };
}

/**
 * Durable local-first Desk conduit store (`desk-state.json`).
 * Holds active routine callouts (TTL-bounded) and idempotent loose ends
 * that project onto the iPad Desk top strip and `02 LOOSE ENDS` zone.
 */
export class BrokerDeskStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private state: PersistedDeskState;

  constructor(supportDirectory: string, options: { now?: () => number; filePath?: string } = {}) {
    this.filePath = options.filePath ?? join(supportDirectory, "desk-state.json");
    this.now = options.now ?? Date.now;
    this.state = this.load();
  }

  snapshot(): DeskStateSnapshot {
    const now = this.now();
    const callouts = this.state.callouts
      .filter((item) => item.expiresAt > now)
      .sort((a, b) => b.createdAt - a.createdAt);
    const looseEnds = this.state.looseEnds
      .filter((item) => !item.cleared)
      .sort((a, b) => b.at - a.at);
    return {
      callouts,
      looseEnds,
      updatedAt: this.state.updatedAt,
    };
  }

  publishCallout(input: PublishDeskCalloutInput): DeskCallout {
    const rawText = typeof input.text === "string" ? input.text : "";
    const text = clampSingleLine(rawText, DESK_CONDUIT_LIMITS.maxCalloutTextChars);
    if (!text) throw new DeskStoreError("callout_text_required");

    const source = optionalTrimmed(input.source, 64) ?? "routine";
    const id = optionalTrimmed(input.id, 128) ?? `${source}:callout`;
    const tone: DeskCalloutTone = input.tone && VALID_TONES.has(input.tone) ? input.tone : "info";
    const requestedTtl = typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs)
      ? Math.round(input.ttlMs)
      : DESK_CONDUIT_LIMITS.defaultCalloutTtlMs;
    const ttlMs = Math.min(
      DESK_CONDUIT_LIMITS.maxCalloutTtlMs,
      Math.max(DESK_CONDUIT_LIMITS.minCalloutTtlMs, requestedTtl),
    );

    const now = this.now();
    const action = sanitizeAction(input.action);
    const callout: DeskCallout = {
      id,
      source,
      text,
      tone,
      createdAt: now,
      expiresAt: now + ttlMs,
      ...(input.speak === true ? { speak: true } : {}),
      ...(action ? { action } : {}),
    };

    const retained = this.state.callouts
      .filter((existing) => existing.id !== id && existing.expiresAt > now);
    retained.unshift(callout);
    this.state.callouts = retained.slice(0, DESK_CONDUIT_LIMITS.maxCallouts);
    this.state.updatedAt = now;
    this.save();
    return callout;
  }

  clearCallout(input: ClearDeskCalloutInput): { removed: number } {
    const id = optionalTrimmed(input.id, 128);
    const source = optionalTrimmed(input.source, 64);
    if (!id && !source) throw new DeskStoreError("callout_id_or_source_required");

    const before = this.state.callouts.length;
    this.state.callouts = this.state.callouts.filter((item) => {
      if (id && item.id === id) return false;
      if (source && item.source === source) return false;
      return true;
    });
    const removed = before - this.state.callouts.length;
    if (removed > 0) {
      this.state.updatedAt = this.now();
      this.save();
    }
    return { removed };
  }

  upsertLooseEnd(input: UpsertDeskLooseEndInput): { looseEnd?: DeskLooseEnd; removed: boolean } {
    const key = optionalTrimmed(input.key, 200);
    if (!key) throw new DeskStoreError("loose_end_key_required");

    if (input.cleared === true) {
      return { removed: this.clearLooseEnd(key).removed };
    }

    const rawTitle = typeof input.title === "string" ? input.title : "";
    const title = clampSingleLine(rawTitle, DESK_CONDUIT_LIMITS.maxLooseEndTitleChars);
    if (!title) throw new DeskStoreError("loose_end_title_required");

    const now = this.now();
    const source = optionalTrimmed(input.source, 64) ?? "routine";
    const subtitle = optionalTrimmed(input.subtitle, DESK_CONDUIT_LIMITS.maxSubtitleChars);
    const project = optionalTrimmed(input.project, 80);
    const url = optionalTrimmed(input.url, 1024);
    const sessionId = optionalTrimmed(input.sessionId, 200);
    const at = typeof input.at === "number" && Number.isFinite(input.at) && input.at > 0
      ? Math.round(input.at)
      : now;

    const looseEnd: DeskLooseEnd = {
      key,
      source,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(project ? { project } : {}),
      at,
      ...(url ? { url } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    const retained = this.state.looseEnds.filter((item) => item.key !== key && !item.cleared);
    retained.unshift(looseEnd);
    retained.sort((a, b) => b.at - a.at);
    this.state.looseEnds = retained.slice(0, DESK_CONDUIT_LIMITS.maxLooseEnds);
    this.state.updatedAt = now;
    this.save();
    return { looseEnd, removed: false };
  }

  clearLooseEnd(key: string): { removed: boolean } {
    const normalized = optionalTrimmed(key, 200);
    if (!normalized) throw new DeskStoreError("loose_end_key_required");
    const before = this.state.looseEnds.length;
    this.state.looseEnds = this.state.looseEnds.filter((item) => item.key !== normalized);
    const removed = this.state.looseEnds.length < before;
    if (removed) {
      this.state.updatedAt = this.now();
      this.save();
    }
    return { removed };
  }

  private load(): PersistedDeskState {
    const empty: PersistedDeskState = { version: 1, updatedAt: 0, callouts: [], looseEnds: [] };
    if (!existsSync(this.filePath)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedDeskState>;
      return {
        version: 1,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
        callouts: Array.isArray(parsed.callouts) ? parsed.callouts : [],
        looseEnds: Array.isArray(parsed.looseEnds) ? parsed.looseEnds : [],
      };
    } catch {
      return empty;
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(temp, this.filePath);
  }
}

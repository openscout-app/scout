/**
 * Orchestrates the zero-authority workspace suggestion pipeline:
 *   allowlist -> bounded plain text -> optional Jev System 1 gate ->
 *   unified runSuggestion() (tools:[] or opt-in just-bash) -> SQLite card.
 */

import { randomBytes } from "node:crypto";
import {
  WORKSPACE_SUGGESTION_LIMITS,
  type SanitizedInboundItem,
  type WorkspaceJevTriageSummary,
  type WorkspaceLane,
  type WorkspaceSuggestionRecord,
  type WorkspaceSuggestionStatus,
  type WorkspaceSuggestionStatusSummary,
  type WorkspaceWatchConfigFile,
} from "@openscout/protocol";
import { loadWorkspaceWatchConfig, workspaceWatchConfigPath } from "./config.js";
import {
  computeSuggestionContentHash,
  runSuggestion,
  type JustBashSuggestionRunner,
  type SuggestionEngine,
} from "./engine.js";
import {
  escapeBidiAndInvisibleControls,
  extractAndAdmitWorkspaceItem,
  type RawWorkspaceInboundInput,
} from "./extract.js";
import { collectSafeLaneFiles } from "./snapshot.js";
import {
  WorkspaceSuggestionConflictError,
  WorkspaceSuggestionNotFoundError,
  WorkspaceSuggestionStore,
} from "./store.js";

const DAY_MS = 24 * 60 * 60_000;

export type WorkspaceJevGate = (
  item: SanitizedInboundItem,
  lanes: readonly WorkspaceLane[],
  signal?: AbortSignal,
) => Promise<WorkspaceJevTriageSummary | null>;

export type WorkspaceIngestOutcome =
  | { status: "suggested"; record: WorkspaceSuggestionRecord }
  | { status: "skipped"; reason: string; ruleId?: string; jev?: WorkspaceJevTriageSummary }
  | { status: "duplicate"; ruleId: string }
  | { status: "capped"; dailyCount: number; dailyItemCap: number };

export interface WorkspaceSuggestionServiceOptions {
  readonly store: WorkspaceSuggestionStore;
  readonly configPath?: string;
  readonly loadConfig?: () => WorkspaceWatchConfigFile;
  readonly resolveEngine: (config: WorkspaceWatchConfigFile) => SuggestionEngine | null;
  readonly jevGate?: WorkspaceJevGate;
  readonly justBashRunner?: JustBashSuggestionRunner;
  readonly onSuggestionCreated?: (record: WorkspaceSuggestionRecord) => void;
  readonly now?: () => number;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

export class WorkspaceSuggestionService {
  private lastIngestAt: number | null = null;
  private lastError: string | null = null;

  constructor(private readonly options: WorkspaceSuggestionServiceOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private config(): WorkspaceWatchConfigFile {
    return this.options.loadConfig
      ? this.options.loadConfig()
      : loadWorkspaceWatchConfig(this.options.configPath ?? workspaceWatchConfigPath());
  }

  status(): WorkspaceSuggestionStatusSummary {
    const cfg = this.config();
    const now = this.now();
    return {
      enabled: cfg.enabled,
      engine: cfg.engine,
      useJevGate: cfg.useJevGate,
      dailyCount: this.options.store.countCreatedSince(now - DAY_MS),
      dailyItemCap: cfg.dailyItemCap,
      openCount: this.options.store.countByStatus("open"),
      ruleCount: cfg.rules.filter((r) => r.enabled).length,
      laneCount: cfg.lanes.length,
      lastIngestAt: this.lastIngestAt,
      lastError: this.lastError,
    };
  }

  list(options: { status?: WorkspaceSuggestionStatus; limit?: number } = {}): WorkspaceSuggestionRecord[] {
    return this.options.store.listSuggestions(options);
  }

  get(id: string): WorkspaceSuggestionRecord | null {
    return this.options.store.getSuggestion(id);
  }

  dismiss(id: string, expectedVersion: string): WorkspaceSuggestionRecord {
    return this.options.store.updateStatus(id, expectedVersion, "dismissed", makeId("ver"), this.now());
  }

  markCopied(id: string, expectedVersion: string): WorkspaceSuggestionRecord {
    return this.options.store.updateStatus(id, expectedVersion, "copied", makeId("ver"), this.now());
  }

  async ingest(raw: RawWorkspaceInboundInput, signal?: AbortSignal): Promise<WorkspaceIngestOutcome> {
    const cfg = this.config();
    const now = this.now();
    this.lastIngestAt = now;

    if (!cfg.enabled) {
      return { status: "skipped", reason: "workspace_watch_disabled" };
    }

    const extracted = extractAndAdmitWorkspaceItem(raw, cfg.rules, now);
    if (!extracted.ok) {
      return { status: "skipped", reason: extracted.reason, ...(extracted.ruleId ? { ruleId: extracted.ruleId } : {}) };
    }

    const { item, rule } = extracted;
    if (this.options.store.hasSeenEvent(item.provenance.source, item.provenance.accountId, item.provenance.externalId, rule.id)) {
      return { status: "duplicate", ruleId: rule.id };
    }

    const dailyCount = this.options.store.countCreatedSince(now - DAY_MS);
    if (dailyCount >= cfg.dailyItemCap) {
      return { status: "capped", dailyCount, dailyItemCap: cfg.dailyItemCap };
    }

    // Optional System 1 non-generative gate (Jev).
    let jev: WorkspaceJevTriageSummary | undefined;
    if (cfg.useJevGate && this.options.jevGate) {
      try {
        const scored = await this.options.jevGate(item, cfg.lanes, signal);
        if (scored) {
          jev = scored;
          if (scored.suggestionKind === "ignore" || scored.suggestionKind === "digest" || (scored.category === "noise" && scored.actionable < 0.35)) {
            this.options.store.claimEvent(item.provenance.source, item.provenance.accountId, item.provenance.externalId, rule.id, now);
            return { status: "skipped", reason: `jev_${scored.suggestionKind}`, ruleId: rule.id, jev };
          }
        }
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        // Fail open to human-review suggestion rather than silently dropping allowlisted mail.
      }
    }

    const engine = this.options.resolveEngine(cfg);
    if (!engine) {
      this.lastError = `suggestion engine unavailable: ${cfg.engine}`;
      return { status: "skipped", reason: "engine_unavailable", ruleId: rule.id, ...(jev ? { jev } : {}) };
    }

    // Resolve optional Gear 2 `just-bash` file snapshot ONLY for the matched static lane.
    const matchedLaneId = jev?.laneId ?? rule.defaultLaneId ?? null;
    const matchedLane = matchedLaneId ? cfg.lanes.find((l) => l.id === matchedLaneId) : undefined;
    const files = matchedLane?.justBashContext ? collectSafeLaneFiles(matchedLane) : undefined;
    const allowedLaneIds = cfg.lanes.map((l) => l.id);

    try {
      const drafted = await runSuggestion({
        item,
        engine,
        allowedLaneIds,
        files,
        justBashRunner: this.options.justBashRunner,
        signal,
      });

      this.options.store.claimEvent(item.provenance.source, item.provenance.accountId, item.provenance.externalId, rule.id, now);
      if (!drafted || drafted.suggestion.kind === "ignore") {
        return { status: "skipped", reason: "model_ignored", ruleId: rule.id, ...(jev ? { jev } : {}) };
      }

      const contentHash = computeSuggestionContentHash(item.provenance, drafted.suggestion);
      const record: WorkspaceSuggestionRecord = {
        id: makeId("wsug"),
        version: makeId("ver"),
        contentHash,
        status: "open",
        ruleId: rule.id,
        createdAt: now,
        updatedAt: now,
        provenance: item.provenance,
        ...(jev ? { jev } : {}),
        suggestion: drafted.suggestion,
        engineId: engine.id,
        engineModel: drafted.model,
        steeringNotes: [],
        plainTextExcerpt: item.plainText.slice(0, 4_000),
      };

      this.options.store.insertSuggestion(record);
      this.lastError = null;
      this.options.onSuggestionCreated?.(record);
      return { status: "suggested", record };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /**
   * HumanLayer Reject-with-Feedback loop: takes a 1-line operator steering note,
   * re-runs `runSuggestion`, validates strictly, and supersedes the previous card.
   */
  async steer(
    id: string,
    expectedVersion: string,
    rawNote: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceSuggestionRecord> {
    const existing = this.options.store.getSuggestion(id);
    if (!existing) throw new WorkspaceSuggestionNotFoundError(`suggestion not found: ${id}`);
    if (existing.version !== expectedVersion) {
      throw new WorkspaceSuggestionConflictError(`stale suggestion version for ${id}`);
    }

    const note = escapeBidiAndInvisibleControls(rawNote.trim()).slice(0, WORKSPACE_SUGGESTION_LIMITS.maxSteeringNoteChars);
    if (!note) throw new Error("steering note is required");

    const cfg = this.config();
    const engine = this.options.resolveEngine(cfg);
    if (!engine) throw new Error(`suggestion engine unavailable: ${cfg.engine}`);

    const item: SanitizedInboundItem = {
      provenance: existing.provenance,
      plainText: existing.plainTextExcerpt,
    };

    const allowedLaneIds = cfg.lanes.map((l) => l.id);
    const matchedLaneId = existing.suggestion.agentCategory ?? existing.jev?.laneId ?? null;
    const matchedLane = matchedLaneId ? cfg.lanes.find((l) => l.id === matchedLaneId) : undefined;
    const files = matchedLane?.justBashContext ? collectSafeLaneFiles(matchedLane) : undefined;

    const drafted = await runSuggestion({
      item,
      engine,
      allowedLaneIds,
      files,
      steeringNote: note,
      justBashRunner: this.options.justBashRunner,
      signal,
    });
    if (!drafted) throw new Error("engine returned no revised suggestion");

    const now = this.now();
    const replacement: WorkspaceSuggestionRecord = {
      id: makeId("wsug"),
      version: makeId("ver"),
      contentHash: computeSuggestionContentHash(existing.provenance, drafted.suggestion),
      status: "open",
      ruleId: existing.ruleId,
      createdAt: now,
      updatedAt: now,
      provenance: existing.provenance,
      ...(existing.jev ? { jev: existing.jev } : {}),
      suggestion: drafted.suggestion,
      engineId: engine.id,
      engineModel: drafted.model,
      steeringNotes: [...existing.steeringNotes, { at: now, note }],
      plainTextExcerpt: existing.plainTextExcerpt,
    };

    this.options.store.supersedeSuggestion(id, expectedVersion, replacement, makeId("ver"), now);
    this.options.onSuggestionCreated?.(replacement);
    return replacement;
  }
}

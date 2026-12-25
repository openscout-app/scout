import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ObservedSessionActivityState, ObservedSessionLink } from "@openscout/protocol";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { assertTestIsolatedUserData, resolveOpenScoutSupportPaths } from "../support-paths.js";
import {
  SESSION_ATTRIBUTION_LIMITS,
  SESSION_ATTRIBUTION_SCHEMA_VERSION,
  type SessionAttributionField,
  type SessionAttributionHit,
  type SessionAttributionMilestone,
  type SessionAttributionPath,
  type SessionAttributionRecord,
  type SessionAttributionSearchInput,
} from "./types.js";

export function sessionAttributionDbPath(): string {
  return join(resolveOpenScoutSupportPaths().controlHome, "attribution", "session-attribution.sqlite");
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA auto_vacuum = INCREMENTAL;

CREATE TABLE IF NOT EXISTS attribution_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_attribution (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT UNIQUE NOT NULL,
  node_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  parent_session_id TEXT,
  subagent_id TEXT,
  agent_nickname TEXT,
  model TEXT,
  title TEXT,
  links_json TEXT NOT NULL,
  cwd TEXT,
  repo_name TEXT,
  branch TEXT,
  head_commit TEXT,
  touched_repos_json TEXT NOT NULL,
  touched_paths_json TEXT NOT NULL,
  goal TEXT,
  latest_intent TEXT,
  milestones_json TEXT NOT NULL,
  commands_json TEXT NOT NULL,
  blockers_json TEXT NOT NULL,
  activity_state TEXT NOT NULL,
  last_activity_at INTEGER,
  transcript_path TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  last_byte_offset INTEGER NOT NULL,
  head_tail_truncated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  identity_text TEXT NOT NULL,
  workspace_text TEXT NOT NULL,
  paths_text TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  milestones_text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_attribution_activity ON session_attribution(last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_attribution_parent ON session_attribution(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_session_attribution_node_harness ON session_attribution(node_id, harness);

CREATE VIRTUAL TABLE IF NOT EXISTS session_attribution_fts USING fts5(
  identity_text,
  workspace_text,
  paths_text,
  summary_text,
  milestones_text,
  content='session_attribution',
  content_rowid='rowid',
  tokenize="unicode61 tokenchars '-_./'"
);

CREATE TRIGGER IF NOT EXISTS session_attribution_ai AFTER INSERT ON session_attribution BEGIN
  INSERT INTO session_attribution_fts(rowid, identity_text, workspace_text, paths_text, summary_text, milestones_text)
  VALUES (new.rowid, new.identity_text, new.workspace_text, new.paths_text, new.summary_text, new.milestones_text);
END;

CREATE TRIGGER IF NOT EXISTS session_attribution_ad AFTER DELETE ON session_attribution BEGIN
  INSERT INTO session_attribution_fts(session_attribution_fts, rowid, identity_text, workspace_text, paths_text, summary_text, milestones_text)
  VALUES ('delete', old.rowid, old.identity_text, old.workspace_text, old.paths_text, old.summary_text, old.milestones_text);
END;

CREATE TRIGGER IF NOT EXISTS session_attribution_au AFTER UPDATE ON session_attribution BEGIN
  INSERT INTO session_attribution_fts(session_attribution_fts, rowid, identity_text, workspace_text, paths_text, summary_text, milestones_text)
  VALUES ('delete', old.rowid, old.identity_text, old.workspace_text, old.paths_text, old.summary_text, old.milestones_text);
  INSERT INTO session_attribution_fts(rowid, identity_text, workspace_text, paths_text, summary_text, milestones_text)
  VALUES (new.rowid, new.identity_text, new.workspace_text, new.paths_text, new.summary_text, new.milestones_text);
END;
`;

export const SESSION_ATTRIBUTION_BY_KEYS_SQL = `
  SELECT session_key, node_id, harness, native_session_id, parent_session_id, subagent_id, agent_nickname, model, title,
    links_json, cwd, repo_name, branch, head_commit, touched_repos_json, touched_paths_json, goal, latest_intent,
    milestones_json, commands_json, blockers_json, activity_state, last_activity_at, transcript_path, mtime_ms,
    size_bytes, last_byte_offset, head_tail_truncated, updated_at
  FROM session_attribution
  WHERE session_key IN (SELECT value FROM json_each(?))
`;

type AttributionRow = {
  session_key: string;
  node_id: string;
  harness: string;
  native_session_id: string;
  parent_session_id: string | null;
  subagent_id: string | null;
  agent_nickname: string | null;
  model: string | null;
  title: string | null;
  links_json: string;
  cwd: string | null;
  repo_name: string | null;
  branch: string | null;
  head_commit: string | null;
  touched_repos_json: string;
  touched_paths_json: string;
  goal: string | null;
  latest_intent: string | null;
  milestones_json: string;
  commands_json: string;
  blockers_json: string;
  activity_state: ObservedSessionActivityState;
  last_activity_at: number | null;
  transcript_path: string;
  mtime_ms: number;
  size_bytes: number;
  last_byte_offset: number;
  head_tail_truncated: number;
  updated_at: number;
  identity_text: string;
  workspace_text: string;
  paths_text: string;
  summary_text: string;
  milestones_text: string;
  rank?: number;
};

/**
 * Expand hyphenated, dotted, slashed, and camelCase identifiers so both exact
 * identifiers (`gpt-6.3-astra`, `DesktopRuntimeSection.tsx`) and component
 * words (`astra`, `desktop`, `runtime`, `rune`) match cleanly in FTS5.
 */
export function expandSearchText(values: readonly (string | null | undefined)[]): string {
  const parts: string[] = [];
  for (const raw of values) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    parts.push(trimmed);
    const punctSplit = trimmed
      .replace(/[-_./:\\/@]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (punctSplit && punctSplit.toLowerCase() !== trimmed.toLowerCase()) {
      parts.push(punctSplit);
    }
    const camelSplit = (punctSplit || trimmed)
      .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
      .replace(/\s+/gu, " ")
      .trim();
    if (camelSplit && camelSplit.toLowerCase() !== (punctSplit || trimmed).toLowerCase()) {
      parts.push(camelSplit);
    }
  }
  return parts.join(" ");
}

function buildSearchColumns(record: SessionAttributionRecord) {
  const linkIds = record.links.map((link) => link.id);
  const identityText = expandSearchText([
    record.harness,
    record.model,
    record.agentNickname,
    record.nativeSessionId,
    record.parentSessionId,
    ...linkIds,
  ]);
  const workspaceText = expandSearchText([
    record.repoName,
    record.branch,
    record.cwd,
    ...record.touchedRepos,
  ]);
  const pathsText = expandSearchText(record.touchedPaths.map((p) => p.path));
  const summaryText = expandSearchText([
    record.title,
    record.goal,
    record.latestIntent,
    ...record.blockers,
  ]);
  const milestonesText = expandSearchText([
    ...record.milestones.map((m) => m.text),
    ...record.commands,
  ]);
  return { identityText, workspaceText, pathsText, summaryText, milestonesText };
}

type AttributionSearchText = "identity_text" | "workspace_text" | "paths_text" | "summary_text" | "milestones_text" | "rank";

function rowToRecord(row: Omit<AttributionRow, AttributionSearchText>): SessionAttributionRecord {
  return {
    sessionKey: row.session_key,
    nodeId: row.node_id,
    harness: row.harness,
    nativeSessionId: row.native_session_id,
    parentSessionId: row.parent_session_id,
    subagentId: row.subagent_id,
    agentNickname: row.agent_nickname,
    model: row.model,
    title: row.title,
    links: JSON.parse(row.links_json) as ObservedSessionLink[],
    cwd: row.cwd,
    repoName: row.repo_name,
    branch: row.branch,
    headCommit: row.head_commit,
    touchedRepos: JSON.parse(row.touched_repos_json) as string[],
    touchedPaths: JSON.parse(row.touched_paths_json) as SessionAttributionPath[],
    goal: row.goal,
    latestIntent: row.latest_intent,
    milestones: JSON.parse(row.milestones_json) as SessionAttributionMilestone[],
    commands: JSON.parse(row.commands_json) as string[],
    blockers: JSON.parse(row.blockers_json) as string[],
    activityState: row.activity_state,
    lastActivityAt: row.last_activity_at,
    transcriptPath: row.transcript_path,
    mtimeMs: row.mtime_ms,
    sizeBytes: row.size_bytes,
    lastByteOffset: row.last_byte_offset,
    headTailTruncated: row.head_tail_truncated === 1,
    updatedAt: row.updated_at,
  };
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "who", "where",
  "are", "was", "were", "being", "been", "have", "has", "had", "into", "about",
  "can", "you", "find", "current", "work", "conducted", "by", "on", "in", "of",
  "to", "is", "it", "vs", "versus",
]);

export function tokenizeQueryTerms(raw: string): string[] {
  const matches = raw.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_./-]*/gu) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      terms.push(token);
    }
    if (terms.length >= 24) break;
  }
  if (terms.length === 0) {
    for (const token of matches) {
      if (token.length >= 2 && !seen.has(token)) {
        seen.add(token);
        terms.push(token);
      }
      if (terms.length >= 8) break;
    }
  }
  return terms;
}

function buildFtsMatch(terms: readonly string[]): string {
  return terms
    .map((term) => {
      const escaped = term.replaceAll('"', '""');
      const isSimpleWord = /^[\p{L}\p{N}]+$/u.test(term) && term.length >= 3;
      return isSimpleWord ? `"${escaped}"*` : `"${escaped}"`;
    })
    .join(" OR ");
}

function recencyMultiplier(lastActivityAt: number | null, state: ObservedSessionActivityState, now: number): number {
  const activeBoost = state === "working" || state === "waiting_for_approval" ? 1.35 : 1.0;
  if (lastActivityAt === null) return 0.5 * activeBoost;
  const ageHours = Math.max(0, (now - lastActivityAt) / 3_600_000);
  // Half-life ~48h; active sessions always get an explicit working boost.
  const decay = 0.25 + 0.75 / (1 + ageHours / 48);
  return decay * activeBoost;
}

function computeMatchEvidence(
  record: SessionAttributionRecord,
  columns: { identity_text: string; workspace_text: string; paths_text: string; summary_text: string; milestones_text: string },
  terms: readonly string[],
): { matchedFields: SessionAttributionField[]; matchedTerms: string[]; snippet: string | null } {
  const fields: Array<[SessionAttributionField, string]> = [
    ["identity", columns.identity_text.toLowerCase()],
    ["workspace", columns.workspace_text.toLowerCase()],
    ["paths", columns.paths_text.toLowerCase()],
    ["summary", columns.summary_text.toLowerCase()],
    ["milestones", columns.milestones_text.toLowerCase()],
  ];
  const matchedFields: SessionAttributionField[] = [];
  const matchedTermsSet = new Set<string>();
  for (const [field, haystack] of fields) {
    let fieldHit = false;
    for (const term of terms) {
      if (haystack.includes(term)) {
        fieldHit = true;
        matchedTermsSet.add(term);
      }
    }
    if (fieldHit) matchedFields.push(field);
  }
  const matchedTerms = [...matchedTermsSet];

  // Pick the most informative matching line for "why it matched".
  const candidates: string[] = [
    ...(record.latestIntent ? [record.latestIntent] : []),
    ...[...record.milestones].reverse().map((m) => m.text),
    ...(record.goal ? [record.goal] : []),
    ...record.touchedPaths.map((p) => p.path),
    ...record.commands,
  ];
  let bestSnippet: string | null = null;
  let bestCount = 0;
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    let count = 0;
    for (const term of matchedTerms) {
      if (lower.includes(term)) count += 1;
    }
    if (count > bestCount) {
      bestCount = count;
      bestSnippet = candidate;
    }
  }
  if (!bestSnippet) {
    bestSnippet = record.latestIntent ?? record.goal ?? record.title ?? null;
  }
  return { matchedFields, matchedTerms, snippet: bestSnippet };
}

export class SessionAttributionStore {
  readonly db: ControlPlaneSqliteDatabase | null;
  readonly path: string;
  private writesSincePrune = 0;

  constructor(
    path?: string,
    options: { readonly?: boolean; maxSessions?: number; maxAgeMs?: number } = {},
  ) {
    if (!path && !options.readonly) {
      assertTestIsolatedUserData("write session attribution index", "OPENSCOUT_CONTROL_HOME");
    }
    this.path = path ?? sessionAttributionDbPath();
    this.maxSessions = options.maxSessions ?? SESSION_ATTRIBUTION_LIMITS.maxSessions;
    this.maxAgeMs = options.maxAgeMs ?? SESSION_ATTRIBUTION_LIMITS.maxAgeMs;

    if (options.readonly) {
      if (this.path !== ":memory:" && !existsSync(this.path)) {
        this.db = null;
        return;
      }
      this.db = openRuntimeSqliteDatabase(this.path, { readonly: true, create: false });
      return;
    }

    if (this.path !== ":memory:") {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      closeSync(openSync(this.path, "a", 0o600));
      chmodSync(this.path, 0o600);
    }
    this.db = openRuntimeSqliteDatabase(this.path, { create: true });
    this.db.exec(SCHEMA);
    this.db.query("INSERT OR REPLACE INTO attribution_meta(key, value) VALUES ('schema_version', ?)").run(
      String(SESSION_ATTRIBUTION_SCHEMA_VERSION),
    );
    if (this.path !== ":memory:") chmodSync(this.path, 0o600);
  }

  private readonly maxSessions: number;
  private readonly maxAgeMs: number;

  close(): void {
    this.db?.close?.();
  }

  get(sessionKey: string): SessionAttributionRecord | null {
    if (!this.db) return null;
    const row = this.db
      .query<AttributionRow>("SELECT * FROM session_attribution WHERE session_key = ?")
      .get(sessionKey);
    return row ? rowToRecord(row) : null;
  }

  /** One statement for the whole list. The search text columns stay on disk. */
  getMany(sessionKeys: readonly string[]): Map<string, SessionAttributionRecord> {
    if (!this.db || sessionKeys.length === 0) return new Map();
    const rows = this.db.query<Omit<AttributionRow, AttributionSearchText>>(SESSION_ATTRIBUTION_BY_KEYS_SQL).all(JSON.stringify(sessionKeys));
    return new Map(rows.map((row) => [row.session_key, rowToRecord(row)]));
  }

  upsert(record: SessionAttributionRecord): void {
    if (!this.db) throw new Error("SessionAttributionStore is read-only");
    const cols = buildSearchColumns(record);
    this.db.query(`
      INSERT INTO session_attribution (
        session_key, node_id, harness, native_session_id,
        parent_session_id, subagent_id, agent_nickname, model, title,
        links_json, cwd, repo_name, branch, head_commit,
        touched_repos_json, touched_paths_json,
        goal, latest_intent, milestones_json, commands_json, blockers_json,
        activity_state, last_activity_at,
        transcript_path, mtime_ms, size_bytes, last_byte_offset, head_tail_truncated, updated_at,
        identity_text, workspace_text, paths_text, summary_text, milestones_text
      ) VALUES (
        ?1, ?2, ?3, ?4,
        ?5, ?6, ?7, ?8, ?9,
        ?10, ?11, ?12, ?13, ?14,
        ?15, ?16,
        ?17, ?18, ?19, ?20, ?21,
        ?22, ?23,
        ?24, ?25, ?26, ?27, ?28, ?29,
        ?30, ?31, ?32, ?33, ?34
      )
      ON CONFLICT(session_key) DO UPDATE SET
        node_id = excluded.node_id,
        harness = excluded.harness,
        native_session_id = excluded.native_session_id,
        parent_session_id = excluded.parent_session_id,
        subagent_id = excluded.subagent_id,
        agent_nickname = excluded.agent_nickname,
        model = excluded.model,
        title = excluded.title,
        links_json = excluded.links_json,
        cwd = excluded.cwd,
        repo_name = excluded.repo_name,
        branch = excluded.branch,
        head_commit = excluded.head_commit,
        touched_repos_json = excluded.touched_repos_json,
        touched_paths_json = excluded.touched_paths_json,
        goal = excluded.goal,
        latest_intent = excluded.latest_intent,
        milestones_json = excluded.milestones_json,
        commands_json = excluded.commands_json,
        blockers_json = excluded.blockers_json,
        activity_state = excluded.activity_state,
        last_activity_at = excluded.last_activity_at,
        transcript_path = excluded.transcript_path,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        last_byte_offset = excluded.last_byte_offset,
        head_tail_truncated = excluded.head_tail_truncated,
        updated_at = excluded.updated_at,
        identity_text = excluded.identity_text,
        workspace_text = excluded.workspace_text,
        paths_text = excluded.paths_text,
        summary_text = excluded.summary_text,
        milestones_text = excluded.milestones_text
    `).run(
      record.sessionKey,
      record.nodeId,
      record.harness,
      record.nativeSessionId,
      record.parentSessionId,
      record.subagentId,
      record.agentNickname,
      record.model,
      record.title,
      JSON.stringify(record.links),
      record.cwd,
      record.repoName,
      record.branch,
      record.headCommit,
      JSON.stringify(record.touchedRepos),
      JSON.stringify(record.touchedPaths),
      record.goal,
      record.latestIntent,
      JSON.stringify(record.milestones),
      JSON.stringify(record.commands),
      JSON.stringify(record.blockers),
      record.activityState,
      record.lastActivityAt,
      record.transcriptPath,
      record.mtimeMs,
      record.sizeBytes,
      record.lastByteOffset,
      record.headTailTruncated ? 1 : 0,
      record.updatedAt,
      cols.identityText,
      cols.workspaceText,
      cols.pathsText,
      cols.summaryText,
      cols.milestonesText,
    );
    if (++this.writesSincePrune >= 64) {
      this.writesSincePrune = 0;
      this.prune(record.updatedAt);
    }
  }

  prune(now = Date.now()): number {
    if (!this.db) return 0;
    const cutoff = now - this.maxAgeMs;
    const before = this.count();
    this.db.query("DELETE FROM session_attribution WHERE COALESCE(last_activity_at, updated_at) < ?").run(cutoff);
    const remaining = this.count();
    if (remaining > this.maxSessions) {
      const excess = remaining - this.maxSessions;
      this.db.query(`
        DELETE FROM session_attribution
        WHERE rowid IN (
          SELECT rowid FROM session_attribution
          ORDER BY COALESCE(last_activity_at, updated_at) ASC, rowid ASC
          LIMIT ?
        )
      `).run(excess);
    }
    const removed = before - this.count();
    if (removed > 0) {
      this.db.exec("PRAGMA incremental_vacuum(64);");
    }
    return removed;
  }

  count(): number {
    if (!this.db) return 0;
    const row = this.db.query<{ c: number }>("SELECT COUNT(*) AS c FROM session_attribution").get();
    return row?.c ?? 0;
  }

  childrenOf(parentSessionId: string): SessionAttributionRecord[] {
    if (!this.db) return [];
    return this.db
      .query<AttributionRow>(
        "SELECT * FROM session_attribution WHERE parent_session_id = ? ORDER BY COALESCE(last_activity_at, updated_at) DESC",
      )
      .all(parentSessionId)
      .map(rowToRecord);
  }

  search(input: SessionAttributionSearchInput = {}): SessionAttributionHit[] {
    if (!this.db) return [];
    const now = input.now ?? Date.now();
    const limit = Math.min(Math.max(1, input.limit ?? 20), 100);
    const terms = input.query ? tokenizeQueryTerms(input.query) : [];
    const modelFilter = input.model?.trim().toLowerCase() || null;
    const harnessFilter = input.harness?.trim().toLowerCase() || null;
    const projectFilter = input.project?.trim().toLowerCase() || null;
    const nodeFilter = input.nodeId?.trim() || null;
    const cutoff = input.maxAgeMs !== undefined ? now - input.maxAgeMs : null;

    const where: string[] = [];
    const params: Array<string | number> = [];

    if (nodeFilter) {
      where.push("s.node_id = ?");
      params.push(nodeFilter);
    }
    if (harnessFilter) {
      where.push("LOWER(s.harness) = ?");
      params.push(harnessFilter);
    }
    if (modelFilter) {
      where.push("LOWER(COALESCE(s.model, '')) LIKE ?");
      params.push(`%${modelFilter}%`);
    }
    if (input.activeOnly) {
      where.push("s.activity_state IN ('working', 'waiting_for_approval')");
    }
    if (cutoff !== null) {
      where.push("COALESCE(s.last_activity_at, s.updated_at) >= ?");
      params.push(cutoff);
    }

    let rows: AttributionRow[];
    if (terms.length > 0) {
      const ftsMatch = buildFtsMatch(terms);
      const sql = `
        SELECT s.*, bm25(session_attribution_fts, 8.0, 6.0, 5.0, 4.0, 2.0) AS rank
        FROM session_attribution_fts
        JOIN session_attribution s ON s.rowid = session_attribution_fts.rowid
        WHERE session_attribution_fts MATCH ?
        ${where.length > 0 ? `AND ${where.join(" AND ")}` : ""}
        ORDER BY rank ASC
        LIMIT ?
      `;
      rows = this.db.query<AttributionRow>(sql).all(ftsMatch, ...params, limit * 4);
    } else {
      const sql = `
        SELECT s.*, 0.0 AS rank
        FROM session_attribution s
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY
          CASE WHEN s.activity_state IN ('working', 'waiting_for_approval') THEN 0 ELSE 1 END ASC,
          COALESCE(s.last_activity_at, s.updated_at) DESC
        LIMIT ?
      `;
      rows = this.db.query<AttributionRow>(sql).all(...params, limit * 4);
    }

    const hits: SessionAttributionHit[] = [];
    for (const row of rows) {
      const record = rowToRecord(row);
      if (projectFilter) {
        const projectHaystack = [
          record.repoName,
          record.cwd,
          ...record.touchedRepos,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!projectHaystack.includes(projectFilter)) continue;
      }

      const evidence = terms.length > 0
        ? computeMatchEvidence(record, row, terms)
        : {
          matchedFields: modelFilter ? (["identity"] as SessionAttributionField[]) : [],
          matchedTerms: modelFilter ? [modelFilter] : [],
          snippet: record.latestIntent ?? record.goal ?? record.title,
        };

      // Coverage boost rewards hits that match MORE of the query's distinct terms
      // (e.g., matching "rune", "electron", AND "astra" beats matching only "rune").
      const termCoverage = terms.length > 0
        ? 0.4 + 0.6 * (evidence.matchedTerms.length / terms.length)
        : 1.0;
      const baseRank = terms.length > 0 ? Math.max(0.1, -(row.rank ?? 0)) : 1.0;
      const score = baseRank * termCoverage * recencyMultiplier(record.lastActivityAt, record.activityState, now);

      hits.push({
        record,
        score,
        matchedFields: evidence.matchedFields,
        matchedTerms: evidence.matchedTerms,
        snippet: evidence.snippet,
      });
    }

    return hits
      .sort((a, b) => b.score - a.score || (b.record.lastActivityAt ?? 0) - (a.record.lastActivityAt ?? 0))
      .slice(0, limit);
  }
}

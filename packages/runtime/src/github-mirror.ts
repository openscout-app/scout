/**
 * Local async SQLite mirror of cross-repo GitHub PRs and Issues (with labels
 * and changed file paths).
 *
 * Tier 1 scope reads NEVER invoke `gh` synchronously — they read this local
 * mirror in <5ms and surface honest `collectedAt` provenance. Written so the
 * exact same upsert methods can be driven locally by `gh` today or by GitHub
 * webhooks on a server later.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import type { SourceCollectionStatus, SourceCoverageState } from "@openscout/protocol";
import { resolveOpenScoutHomeForEnv } from "./support-paths.js";
import { execSystemFile } from "./system-probes/exec.js";

export const GITHUB_MIRROR_DB_ENV = "OPENSCOUT_GITHUB_MIRROR_DB";

export type GitHubMirrorPullRequest = {
  repoSlug: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  author: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  url: string | null;
  labels: readonly string[];
  changedPaths: readonly string[];
  updatedAt: number;
  syncedAt: number;
};

export type GitHubMirrorIssue = {
  repoSlug: string;
  number: number;
  title: string;
  state: string;
  author: string | null;
  url: string | null;
  labels: readonly string[];
  linkedPaths: readonly string[];
  updatedAt: number;
  syncedAt: number;
};

export type GitHubMirrorSyncRecord = {
  workspaceId: string;
  repoSlug: string;
  kind: "pr" | "issue";
  /** Last SUCCESSFUL sync timestamp (null if never succeeded). Never overwritten on failure. */
  lastSyncedAt: number | null;
  /** Most recent sync attempt timestamp (success or failure). */
  lastAttemptAt: number;
  ok: boolean;
  /** Observation completeness for this partition: only "complete" may retire unseen items. */
  coverage: SourceCoverageState;
  /** Monotonic observation generation incremented on every complete enumeration. */
  generation: number;
  note: string | null;
  itemCount: number;
};

export type GitHubMirrorStoreOptions = {
  path?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS github_prs (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  repo_slug TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  is_draft INTEGER NOT NULL DEFAULT 0,
  author TEXT,
  head_branch TEXT,
  base_branch TEXT,
  url TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  changed_paths_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, repo_slug, number)
);
CREATE INDEX IF NOT EXISTS github_prs_state_idx ON github_prs (workspace_id, state, updated_at DESC);

CREATE TABLE IF NOT EXISTS github_issues (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  repo_slug TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  author TEXT,
  url TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  linked_paths_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, repo_slug, number)
);
CREATE INDEX IF NOT EXISTS github_issues_state_idx ON github_issues (workspace_id, state, updated_at DESC);

CREATE TABLE IF NOT EXISTS github_sync_status (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  repo_slug TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pr', 'issue')),
  last_synced_at INTEGER,
  last_attempt_at INTEGER NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  coverage TEXT NOT NULL DEFAULT 'complete' CHECK (coverage IN ('complete', 'partial', 'unavailable')),
  generation INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  item_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, repo_slug, kind)
);
`;

const SCHEMA_VERSION = 2;

export function resolveGitHubMirrorDbPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[GITHUB_MIRROR_DB_ENV]?.trim();
  if (explicit) return explicit;
  return join(resolveOpenScoutHomeForEnv(env), "cache", "github-mirror.sqlite");
}

function parseJsonStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
  return [];
}

function normalizeRepoKey(repoSlug: string): string {
  return repoSlug
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/^https?:\/\/[^/]+\//, "")
    .replace(/^git@[^:]+:/, "");
}

type PrRow = {
  repo_slug: string;
  number: number;
  title: string;
  state: string;
  is_draft: number;
  author: string | null;
  head_branch: string | null;
  base_branch: string | null;
  url: string | null;
  labels_json: string;
  changed_paths_json: string;
  updated_at: number;
  synced_at: number;
};

type IssueRow = {
  repo_slug: string;
  number: number;
  title: string;
  state: string;
  author: string | null;
  url: string | null;
  labels_json: string;
  linked_paths_json: string;
  updated_at: number;
  synced_at: number;
};

type SyncRow = {
  workspace_id: string;
  repo_slug: string;
  kind: "pr" | "issue";
  last_synced_at: number | null;
  last_attempt_at: number;
  ok: number;
  coverage?: string | null;
  generation?: number | null;
  note: string | null;
  item_count: number;
};

type SqliteDatabase = Database & {
  transaction<TArgs extends unknown[], TResult>(callback: (...args: TArgs) => TResult): (...args: TArgs) => TResult;
};

export class GitHubMirrorStore {
  readonly path: string;
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  constructor(options: GitHubMirrorStoreOptions = {}) {
    this.path = options.path ?? resolveGitHubMirrorDbPath(options.env ?? process.env);
    this.now = options.now ?? Date.now;
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    this.db = new Database(this.path, { create: true }) as SqliteDatabase;
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const version = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version >= SCHEMA_VERSION) return;
    this.db.transaction(() => {
      if (version === 0) {
        this.db.exec(SCHEMA);
      } else if (version === 1) {
        const cols = new Set(
          (this.db.query("PRAGMA table_info(github_sync_status)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (!cols.has("coverage")) {
          this.db.exec("ALTER TABLE github_sync_status ADD COLUMN coverage TEXT NOT NULL DEFAULT 'complete'");
        }
        if (!cols.has("generation")) {
          this.db.exec("ALTER TABLE github_sync_status ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
        }
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    })();
  }

  replaceRepoPullRequests(
    repoSlug: string,
    prs: readonly Omit<GitHubMirrorPullRequest, "repoSlug" | "syncedAt">[],
    options?: { workspaceId?: string; note?: string | null; coverage?: "complete" | "partial" },
  ): void {
    const workspaceId = options?.workspaceId ?? "default";
    const coverage = options?.coverage ?? "complete";
    const key = normalizeRepoKey(repoSlug);
    const syncedAt = this.now();
    this.db.transaction(() => {
      // Only a complete enumeration may retire unseen rows; partial/capped scans upsert observed rows only.
      if (coverage === "complete") {
        this.db.query("DELETE FROM github_prs WHERE workspace_id = ? AND repo_slug = ?").run(workspaceId, key);
      }
      const stmt = this.db.query(`
        INSERT INTO github_prs
          (workspace_id, repo_slug, number, title, state, is_draft, author, head_branch, base_branch, url, labels_json, changed_paths_json, updated_at, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, repo_slug, number) DO UPDATE SET
          title = excluded.title,
          state = excluded.state,
          is_draft = excluded.is_draft,
          author = excluded.author,
          head_branch = excluded.head_branch,
          base_branch = excluded.base_branch,
          url = excluded.url,
          labels_json = excluded.labels_json,
          changed_paths_json = excluded.changed_paths_json,
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at
      `);
      for (const pr of prs) {
        stmt.run(
          workspaceId,
          key,
          pr.number,
          pr.title,
          pr.state,
          pr.isDraft ? 1 : 0,
          pr.author,
          pr.headBranch,
          pr.baseBranch,
          pr.url,
          JSON.stringify(pr.labels),
          JSON.stringify(pr.changedPaths),
          pr.updatedAt,
          syncedAt,
        );
      }
      const countRow = this.db
        .query("SELECT COUNT(*) as c FROM github_prs WHERE workspace_id = ? AND repo_slug = ?")
        .get(workspaceId, key) as { c: number };
      const genBump = coverage === "complete" ? 1 : 0;
      this.db
        .query(`
          INSERT INTO github_sync_status (workspace_id, repo_slug, kind, last_synced_at, last_attempt_at, ok, coverage, generation, note, item_count)
          VALUES (?, ?, 'pr', ?, ?, 1, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, repo_slug, kind) DO UPDATE SET
            last_synced_at = excluded.last_synced_at,
            last_attempt_at = excluded.last_attempt_at,
            ok = 1,
            coverage = excluded.coverage,
            generation = github_sync_status.generation + ?,
            note = excluded.note,
            item_count = excluded.item_count
        `)
        .run(workspaceId, key, syncedAt, syncedAt, coverage, genBump, options?.note ?? null, countRow.c, genBump);
    })();
  }

  replaceRepoIssues(
    repoSlug: string,
    issues: readonly Omit<GitHubMirrorIssue, "repoSlug" | "syncedAt">[],
    options?: { workspaceId?: string; note?: string | null; coverage?: "complete" | "partial" },
  ): void {
    const workspaceId = options?.workspaceId ?? "default";
    const coverage = options?.coverage ?? "complete";
    const key = normalizeRepoKey(repoSlug);
    const syncedAt = this.now();
    this.db.transaction(() => {
      if (coverage === "complete") {
        this.db.query("DELETE FROM github_issues WHERE workspace_id = ? AND repo_slug = ?").run(workspaceId, key);
      }
      const stmt = this.db.query(`
        INSERT INTO github_issues
          (workspace_id, repo_slug, number, title, state, author, url, labels_json, linked_paths_json, updated_at, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, repo_slug, number) DO UPDATE SET
          title = excluded.title,
          state = excluded.state,
          author = excluded.author,
          url = excluded.url,
          labels_json = excluded.labels_json,
          linked_paths_json = excluded.linked_paths_json,
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at
      `);
      for (const issue of issues) {
        stmt.run(
          workspaceId,
          key,
          issue.number,
          issue.title,
          issue.state,
          issue.author,
          issue.url,
          JSON.stringify(issue.labels),
          JSON.stringify(issue.linkedPaths),
          issue.updatedAt,
          syncedAt,
        );
      }
      const countRow = this.db
        .query("SELECT COUNT(*) as c FROM github_issues WHERE workspace_id = ? AND repo_slug = ?")
        .get(workspaceId, key) as { c: number };
      const genBump = coverage === "complete" ? 1 : 0;
      this.db
        .query(`
          INSERT INTO github_sync_status (workspace_id, repo_slug, kind, last_synced_at, last_attempt_at, ok, coverage, generation, note, item_count)
          VALUES (?, ?, 'issue', ?, ?, 1, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, repo_slug, kind) DO UPDATE SET
            last_synced_at = excluded.last_synced_at,
            last_attempt_at = excluded.last_attempt_at,
            ok = 1,
            coverage = excluded.coverage,
            generation = github_sync_status.generation + ?,
            note = excluded.note,
            item_count = excluded.item_count
        `)
        .run(workspaceId, key, syncedAt, syncedAt, coverage, genBump, options?.note ?? null, countRow.c, genBump);
    })();
  }

  recordSyncFailure(
    repoSlug: string,
    kind: "pr" | "issue",
    note: string,
    options?: { workspaceId?: string },
  ): void {
    const workspaceId = options?.workspaceId ?? "default";
    const key = normalizeRepoKey(repoSlug);
    const attemptAt = this.now();
    // Never overwrite last_synced_at or generation when a sync fails so stale cached rows stay honestly timestamped.
    this.db
      .query(`
        INSERT INTO github_sync_status (workspace_id, repo_slug, kind, last_synced_at, last_attempt_at, ok, coverage, generation, note, item_count)
        VALUES (?, ?, ?, NULL, ?, 0, 'unavailable', 0, ?, 0)
        ON CONFLICT(workspace_id, repo_slug, kind) DO UPDATE SET
          last_attempt_at = excluded.last_attempt_at,
          ok = 0,
          coverage = CASE WHEN github_sync_status.last_synced_at IS NULL THEN 'unavailable' ELSE 'partial' END,
          note = excluded.note
      `)
      .run(workspaceId, key, kind, attemptAt, note);
  }

  listPullRequests(options?: {
    workspaceId?: string;
    state?: string;
    repoSlug?: string;
    limit?: number;
  }): GitHubMirrorPullRequest[] {
    const where: string[] = ["workspace_id = ?"];
    const params: (string | number)[] = [options?.workspaceId ?? "default"];
    if (options?.state) {
      where.push("UPPER(state) = UPPER(?)");
      params.push(options.state);
    }
    if (options?.repoSlug) {
      where.push("repo_slug = ?");
      params.push(normalizeRepoKey(options.repoSlug));
    }
    const limitSql = options?.limit !== undefined ? " LIMIT ?" : "";
    const sql = `SELECT * FROM github_prs WHERE ${where.join(" AND ")} ORDER BY updated_at DESC${limitSql}`;
    const rows = (
      options?.limit !== undefined ? this.db.query(sql).all(...params, options.limit) : this.db.query(sql).all(...params)
    ) as PrRow[];
    return rows.map((row) => ({
      repoSlug: row.repo_slug,
      number: row.number,
      title: row.title,
      state: row.state,
      isDraft: row.is_draft === 1,
      author: row.author,
      headBranch: row.head_branch,
      baseBranch: row.base_branch,
      url: row.url,
      labels: parseJsonStringList(row.labels_json),
      changedPaths: parseJsonStringList(row.changed_paths_json),
      updatedAt: row.updated_at,
      syncedAt: row.synced_at,
    }));
  }

  listIssues(options?: {
    workspaceId?: string;
    state?: string;
    repoSlug?: string;
    limit?: number;
  }): GitHubMirrorIssue[] {
    const where: string[] = ["workspace_id = ?"];
    const params: (string | number)[] = [options?.workspaceId ?? "default"];
    if (options?.state) {
      where.push("UPPER(state) = UPPER(?)");
      params.push(options.state);
    }
    if (options?.repoSlug) {
      where.push("repo_slug = ?");
      params.push(normalizeRepoKey(options.repoSlug));
    }
    const limitSql = options?.limit !== undefined ? " LIMIT ?" : "";
    const sql = `SELECT * FROM github_issues WHERE ${where.join(" AND ")} ORDER BY updated_at DESC${limitSql}`;
    const rows = (
      options?.limit !== undefined ? this.db.query(sql).all(...params, options.limit) : this.db.query(sql).all(...params)
    ) as IssueRow[];
    return rows.map((row) => ({
      repoSlug: row.repo_slug,
      number: row.number,
      title: row.title,
      state: row.state,
      author: row.author,
      url: row.url,
      labels: parseJsonStringList(row.labels_json),
      linkedPaths: parseJsonStringList(row.linked_paths_json),
      updatedAt: row.updated_at,
      syncedAt: row.synced_at,
    }));
  }

  listSyncStatus(options?: { workspaceId?: string; repoSlugs?: readonly string[] }): GitHubMirrorSyncRecord[] {
    const workspaceId = options?.workspaceId ?? "default";
    const rows = this.db
      .query("SELECT * FROM github_sync_status WHERE workspace_id = ? ORDER BY repo_slug ASC, kind ASC")
      .all(workspaceId) as SyncRow[];
    const filterSet = options?.repoSlugs ? new Set(options.repoSlugs.map(normalizeRepoKey)) : null;
    return rows
      .filter((r) => !filterSet || filterSet.has(r.repo_slug))
      .map((r) => ({
        workspaceId: r.workspace_id,
        repoSlug: r.repo_slug,
        kind: r.kind,
        lastSyncedAt: r.last_synced_at,
        lastAttemptAt: r.last_attempt_at,
        ok: r.ok === 1,
        coverage: (r.coverage === "complete" || r.coverage === "partial" || r.coverage === "unavailable"
          ? r.coverage
          : "complete") as SourceCoverageState,
        generation: r.generation ?? 0,
        note: r.note,
        itemCount: r.item_count,
      }));
  }

  collectionStatus(options?: { workspaceId?: string; repoSlugs?: readonly string[] }): SourceCollectionStatus {
    const statuses = this.listSyncStatus(options);
    if (statuses.length === 0) {
      return {
        at: null,
        ok: false,
        coverage: "unavailable",
        generation: 0,
        note: "not yet synced",
        placement: "portable",
        itemCount: 0,
      };
    }
    const syncedTimes = statuses.map((s) => s.lastSyncedAt).filter((t): t is number => t !== null);
    const oldestSync = syncedTimes.length > 0 ? Math.min(...syncedTimes) : null;
    const failed = statuses.filter((s) => !s.ok);
    const allUnavailable = statuses.every((s) => s.coverage === "unavailable");
    const allComplete = failed.length === 0 && statuses.every((s) => s.coverage === "complete");
    const coverage: SourceCoverageState = allComplete ? "complete" : allUnavailable ? "unavailable" : "partial";
    const notes = statuses.map((s) => s.note).filter((n): n is string => Boolean(n));
    const totalItems = statuses.reduce((sum, s) => sum + s.itemCount, 0);
    const generation = statuses.reduce((sum, s) => sum + s.generation, 0);
    return {
      at: oldestSync,
      ok: failed.length === 0,
      coverage,
      generation,
      note:
        failed.length > 0
          ? `${failed.length} repo sync(s) failed: ${failed[0]?.note ?? "error"}`
          : notes.length > 0
            ? notes[0]
            : undefined,
      placement: "portable",
      itemCount: totalItems,
    };
  }
}

export function openGitHubMirrorStore(options: GitHubMirrorStoreOptions = {}): GitHubMirrorStore {
  return new GitHubMirrorStore(options);
}

/**
 * Async background sync for one repo via `gh` CLI (never invoked on Tier 1 read path).
 */
export async function syncGitHubRepoViaGh(
  store: GitHubMirrorStore,
  repoSlug: string,
  options?: { workspaceId?: string; limit?: number; timeoutMs?: number; now?: () => number },
): Promise<{ prs: number; issues: number; errors: string[] }> {
  const limitNum = options?.limit ?? 50;
  const limit = String(limitNum);
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const nowFn = options?.now ?? Date.now;
  const errors: string[] = [];
  let prCount = 0;
  let issueCount = 0;

  async function runGh(args: string[]): Promise<string> {
    const res = await execSystemFile("gh", args, {
      timeoutMs,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
      probeId: "github-mirror-sync",
    });
    return res.stdout;
  }

  try {
    const out = await runGh([
      "pr",
      "list",
      "--repo",
      repoSlug,
      "--state",
      "open",
      "--limit",
      limit,
      "--json",
      "number,title,state,isDraft,author,headRefName,baseRefName,url,labels,files,updatedAt",
    ]);
    const raw = JSON.parse(out) as Array<{
      number: number;
      title: string;
      state: string;
      isDraft?: boolean;
      author?: { login?: string } | null;
      headRefName?: string | null;
      baseRefName?: string | null;
      url?: string | null;
      labels?: Array<{ name?: string }>;
      files?: Array<{ path?: string }>;
      updatedAt?: string;
    }>;
    const prs = raw.map((r) => ({
      number: r.number,
      title: r.title,
      state: r.state || "OPEN",
      isDraft: Boolean(r.isDraft),
      author: r.author?.login ?? null,
      headBranch: r.headRefName ?? null,
      baseBranch: r.baseRefName ?? null,
      url: r.url ?? null,
      labels: (r.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
      changedPaths: (r.files ?? []).map((f) => f.path ?? "").filter(Boolean),
      updatedAt: r.updatedAt ? Date.parse(r.updatedAt) || nowFn() : nowFn(),
    }));
    const isCapped = raw.length >= limitNum;
    const note = isCapped ? `capped at limit ${limitNum}` : null;
    store.replaceRepoPullRequests(repoSlug, prs, {
      workspaceId: options?.workspaceId,
      note,
      coverage: isCapped ? "partial" : "complete",
    });
    prCount = prs.length;
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    store.recordSyncFailure(repoSlug, "pr", note, { workspaceId: options?.workspaceId });
    errors.push(`pr: ${note}`);
  }

  try {
    const out = await runGh([
      "issue",
      "list",
      "--repo",
      repoSlug,
      "--state",
      "open",
      "--limit",
      limit,
      "--json",
      "number,title,state,author,url,labels,updatedAt",
    ]);
    const raw = JSON.parse(out) as Array<{
      number: number;
      title: string;
      state: string;
      author?: { login?: string } | null;
      url?: string | null;
      labels?: Array<{ name?: string }>;
      updatedAt?: string;
    }>;
    const issues = raw.map((r) => ({
      number: r.number,
      title: r.title,
      state: r.state || "OPEN",
      author: r.author?.login ?? null,
      url: r.url ?? null,
      labels: (r.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
      linkedPaths: [],
      updatedAt: r.updatedAt ? Date.parse(r.updatedAt) || nowFn() : nowFn(),
    }));
    const isCapped = raw.length >= limitNum;
    const note = isCapped ? `capped at limit ${limitNum}` : null;
    store.replaceRepoIssues(repoSlug, issues, {
      workspaceId: options?.workspaceId,
      note,
      coverage: isCapped ? "partial" : "complete",
    });
    issueCount = issues.length;
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    store.recordSyncFailure(repoSlug, "issue", note, { workspaceId: options?.workspaceId });
    errors.push(`issue: ${note}`);
  }

  return { prs: prCount, issues: issueCount, errors };
}

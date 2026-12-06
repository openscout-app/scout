import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

import { Database } from "bun:sqlite";

import {
  DEFAULT_SCOPE_TAXONOMY,
  canonicalizeFacets,
  matchScope,
  normalizeRepoFacet,
  normalizeSlugSegment,
  parseScope,
  type ScopeTaxonomy,
} from "@openscout/protocol";

import { resolveOpenScoutHomeForEnv } from "../support-paths.js";

/**
 * Scoped durable memory: a local SQLite + FTS5 ledger that every harness
 * reads and writes through the same API. Entries are never edited in place:
 * a change is a supersession (a new entry plus a pointer from the old one),
 * and removal is a soft delete. Nothing here needs the broker or scoutd.
 */

export type MemoryScope = "operator" | `project:${string}` | `role:${string}`;
export type MemoryTrust = "explicit" | "receipt" | "inferred";

export const MEMORY_TRUST_LEVELS: readonly MemoryTrust[] = ["explicit", "receipt", "inferred"];
export const MEMORY_DB_ENV = "OPENSCOUT_MEMORY_DB";
export const MEMORY_HOT_BLOCK_DEFAULT_BYTES = { operator: 1536, project: 3072, role: 3072 } as const;

export type MemoryEntry = {
  id: string;
  workspaceId: string;
  ownerId: string;
  scope: MemoryScope;
  title: string;
  body: string;
  tags: string[];
  /** System-validated dotted taxonomy facets (e.g. ["platform.ios", "lang.typescript"]). */
  facets: string[];
  pinned: boolean;
  trust: MemoryTrust;
  sourceRef: string | null;
  verifiedAt: number;
  createdAt: number;
  updatedAt: number;
  ttlAt: number | null;
  supersededBy: string | null;
  forgottenAt: number | null;
};

export type MemoryPutInput = {
  scope: string;
  workspaceId?: string;
  ownerId?: string;
  idempotencyKey?: string | null;
  title: string;
  body: string;
  tags?: string[];
  facets?: string[];
  taxonomy?: ScopeTaxonomy;
  pinned?: boolean;
  trust?: MemoryTrust;
  sourceRef?: string | null;
  verifiedAt?: number;
  ttlAt?: number | null;
};

export type MemorySupersedeInput = {
  title: string;
  body: string;
  /** Defaults to the superseded entry's tags. */
  tags?: string[];
  /** Defaults to the superseded entry's facets. */
  facets?: string[];
  taxonomy?: ScopeTaxonomy;
  /** Defaults to the superseded entry's pin. */
  pinned?: boolean;
  trust?: MemoryTrust;
  sourceRef?: string | null;
  verifiedAt?: number;
  ttlAt?: number | null;
};

export type MemoryListOptions = {
  workspaceId?: string;
  scope?: string;
  scopes?: string[];
  pinned?: boolean;
  includeSuperseded?: boolean;
  includeExpired?: boolean;
  limit?: number;
};

export type MemoryScopeQueryOptions = {
  scopeExpr: string;
  roleSlug?: string;
  workspaceId?: string;
  taxonomy?: ScopeTaxonomy;
  pinned?: boolean;
  includeSuperseded?: boolean;
  includeExpired?: boolean;
  limit?: number;
};

export type MemorySearchOptions = Omit<MemoryListOptions, "pinned"> & { limit?: number };

export type MemorySearchHit = MemoryEntry & { rank: number };

export type MemoryHotBlockOptions = {
  scopes: string[];
  workspaceId?: string;
  /** Total UTF-8 byte cap for the block. Defaults to the sum of each scope's default budget. */
  maxBytes?: number;
};

export type MemoryHotBlock = {
  text: string;
  bytes: number;
  maxBytes: number;
  entryIds: string[];
  omitted: number;
};

export type MemorySyncResult = { dir: string; files: string[] };

export type MemoryStoreOptions = {
  path?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export class MemoryValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MemoryValidationError";
    this.code = code;
  }
}

const SCOPE_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const MAX_TITLE_BYTES = 512;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
const HOT_ENTRY_BODY_CHARS = 280;

export function parseMemoryScope(value: string): MemoryScope {
  const scope = typeof value === "string" ? value.trim() : "";
  if (scope === "operator") return scope;
  const match = scope.match(/^(project|role):(.+)$/);
  if (match && SCOPE_NAME.test(match[2]!)) return scope as MemoryScope;
  throw new MemoryValidationError(
    "invalid_scope",
    `invalid memory scope ${JSON.stringify(value)}: use "operator", "project:<slug>" or "role:<name>", where the slug or name is lowercase letters, digits, ".", "_" or "-".`,
  );
}

export function isMemoryScope(value: string): value is MemoryScope {
  try {
    parseMemoryScope(value);
    return true;
  } catch {
    return false;
  }
}

export function defaultMemoryHotBlockBytes(scope: MemoryScope): number {
  if (scope === "operator") return MEMORY_HOT_BLOCK_DEFAULT_BYTES.operator;
  return scope.startsWith("role:") ? MEMORY_HOT_BLOCK_DEFAULT_BYTES.role : MEMORY_HOT_BLOCK_DEFAULT_BYTES.project;
}

export function resolveMemoryDbPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[MEMORY_DB_ENV]?.trim();
  if (explicit) return explicit;
  return join(resolveOpenScoutHomeForEnv(env), "memory", "memory.sqlite");
}

export function newMemoryId(now = Date.now()): string {
  return `mem_${now.toString(36)}${randomBytes(6).toString("hex")}`;
}

function validateTrust(value: string | undefined): MemoryTrust {
  if (value === undefined) return "explicit";
  if ((MEMORY_TRUST_LEVELS as readonly string[]).includes(value)) return value as MemoryTrust;
  throw new MemoryValidationError("invalid_trust", `invalid trust ${JSON.stringify(value)}: use explicit, receipt or inferred.`);
}

function validateText(field: "title" | "body", value: unknown, maxBytes: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MemoryValidationError(`missing_${field}`, `memory ${field} must be a non-empty string.`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new MemoryValidationError(`${field}_too_large`, `memory ${field} is over ${maxBytes} bytes.`);
  }
  return field === "title" ? value.trim() : value;
}

function validateTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) throw new MemoryValidationError("invalid_tags", "memory tags must be an array of strings.");
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") throw new MemoryValidationError("invalid_tags", "memory tags must be strings.");
    const tag = raw.trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) throw new MemoryValidationError("invalid_tags", `memory tag ${JSON.stringify(tag)} is over ${MAX_TAG_LENGTH} characters.`);
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > MAX_TAGS) throw new MemoryValidationError("invalid_tags", `memory entries take at most ${MAX_TAGS} tags.`);
  return out;
}

function validateFacets(facets: unknown, taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY): string[] {
  if (facets === undefined) return [];
  if (!Array.isArray(facets)) {
    throw new MemoryValidationError("invalid_facets", "memory facets must be an array of strings.");
  }
  const strings: string[] = [];
  for (const raw of facets) {
    if (typeof raw !== "string") {
      throw new MemoryValidationError("invalid_facets", "memory facets must be strings.");
    }
    const trimmed = raw.trim();
    if (trimmed) strings.push(trimmed);
  }
  if (strings.length > MAX_TAGS) {
    throw new MemoryValidationError("invalid_facets", `memory entries take at most ${MAX_TAGS} facets.`);
  }
  const res = canonicalizeFacets(strings, taxonomy);
  if (res.errors.length > 0) {
    const first = res.errors[0]!;
    const hint = first.suggestion ? ` Did you mean "${first.suggestion}"?` : "";
    throw new MemoryValidationError("invalid_facets", `${first.error}${hint}`);
  }
  return res.facets;
}

const IDENTITY_TOKEN = /^[a-z0-9][a-z0-9._:@-]{0,127}$/;

function validateIdToken(field: string, value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  if (!IDENTITY_TOKEN.test(trimmed.toLowerCase())) {
    throw new MemoryValidationError(
      `invalid_${field}`,
      `${field} must be lowercase letters, digits, ".", "_", ":", "@" or "-".`,
    );
  }
  return trimmed.toLowerCase();
}

export function effectiveMemoryFacets(entry: Pick<MemoryEntry, "scope" | "facets">): string[] {
  const set = new Set<string>(entry.facets);
  if (entry.scope.startsWith("role:")) {
    const slug = normalizeSlugSegment(entry.scope.slice("role:".length));
    if (slug) set.add(`agent.${slug}`);
  } else if (entry.scope.startsWith("project:")) {
    const repoFacet = normalizeRepoFacet(entry.scope.slice("project:".length));
    if (repoFacet) set.add(repoFacet);
  }
  set.add("kind.memory");
  return Array.from(set).sort();
}

function validateEpoch(field: string, value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new MemoryValidationError("invalid_time", `${field} must be epoch milliseconds.`);
  }
  return Math.floor(value);
}

/** Quote each word so FTS5 operators in user text are matched literally. */
export function memoryFtsQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((term) => term.replace(/"/g, "").trim())
    .filter((term) => term.length > 0);
  return terms.map((term) => `"${term}"`).join(" ");
}

type EntryRow = {
  id: string;
  workspace_id?: string | null;
  owner_id?: string | null;
  scope: string;
  title: string;
  body: string;
  tags: string;
  facets?: string | null;
  pinned: number;
  trust: string;
  source_ref: string | null;
  verified_at: number;
  created_at: number;
  updated_at: number;
  ttl_at: number | null;
  superseded_by: string | null;
  forgotten_at: number | null;
  rank?: number;
};

function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
  return [];
}

function rowToEntry(row: EntryRow): MemoryEntry {
  return {
    id: row.id,
    workspaceId: row.workspace_id || "default",
    ownerId: row.owner_id || "operator",
    scope: row.scope as MemoryScope,
    title: row.title,
    body: row.body,
    tags: parseStringArrayJson(row.tags),
    facets: parseStringArrayJson(row.facets),
    pinned: row.pinned === 1,
    trust: row.trust as MemoryTrust,
    sourceRef: row.source_ref,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ttlAt: row.ttl_at,
    supersededBy: row.superseded_by,
    forgottenAt: row.forgotten_at,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  owner_id TEXT NOT NULL DEFAULT 'operator',
  idempotency_key TEXT,
  scope TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  facets TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  trust TEXT NOT NULL DEFAULT 'explicit' CHECK (trust IN ('explicit', 'receipt', 'inferred')),
  source_ref TEXT,
  verified_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ttl_at INTEGER,
  superseded_by TEXT,
  forgotten_at INTEGER
);
CREATE INDEX IF NOT EXISTS memory_entries_scope_idx ON memory_entries (scope, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_entries_workspace_idx ON memory_entries (workspace_id, pinned DESC, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS memory_entries_idempotency_idx
  ON memory_entries (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(
  entry_id UNINDEXED,
  title,
  body,
  tags,
  scope,
  tokenize = 'porter unicode61'
);
`;

const SCHEMA_VERSION = 3;

type SqliteDatabase = Database & {
  transaction<TArgs extends unknown[], TResult>(callback: (...args: TArgs) => TResult): (...args: TArgs) => TResult;
};

export class MemoryStore {
  readonly path: string;
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.path = options.path ?? resolveMemoryDbPath(options.env ?? process.env);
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
    if (version > SCHEMA_VERSION) {
      throw new Error(`memory database ${this.path} has schema version ${version}; this Scout reads up to ${SCHEMA_VERSION}. Update Scout.`);
    }
    if (version === SCHEMA_VERSION) return;
    this.db.transaction(() => {
      if (version === 0) {
        this.db.exec(SCHEMA);
      } else {
        const cols = new Set(
          (this.db.query("PRAGMA table_info(memory_entries)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (!cols.has("workspace_id")) {
          this.db.exec("ALTER TABLE memory_entries ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default'");
        }
        if (!cols.has("owner_id")) {
          this.db.exec("ALTER TABLE memory_entries ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'operator'");
        }
        if (!cols.has("facets")) {
          this.db.exec("ALTER TABLE memory_entries ADD COLUMN facets TEXT NOT NULL DEFAULT '[]'");
        }
        if (!cols.has("idempotency_key")) {
          this.db.exec("ALTER TABLE memory_entries ADD COLUMN idempotency_key TEXT");
        }
        this.db.exec(
          "CREATE INDEX IF NOT EXISTS memory_entries_workspace_idx ON memory_entries (workspace_id, pinned DESC, updated_at DESC)",
        );
        this.db.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS memory_entries_idempotency_idx ON memory_entries (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL",
        );
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    })();
  }

  private row(id: string): EntryRow | null {
    return this.db.query("SELECT * FROM memory_entries WHERE id = ?").get(id) as EntryRow | null;
  }

  private indexFts(entry: MemoryEntry): void {
    this.db.query("DELETE FROM memory_entries_fts WHERE entry_id = ?").run(entry.id);
    const searchableTags = [...entry.tags, ...entry.facets].join(" ");
    this.db
      .query("INSERT INTO memory_entries_fts (entry_id, title, body, tags, scope) VALUES (?, ?, ?, ?, ?)")
      .run(entry.id, entry.title, entry.body, searchableTags, entry.scope);
  }

  private insert(entry: MemoryEntry, idempotencyKey: string | null = null): void {
    this.db
      .query(`INSERT INTO memory_entries
        (id, workspace_id, owner_id, idempotency_key, scope, title, body, tags, facets, pinned, trust, source_ref, verified_at, created_at, updated_at, ttl_at, superseded_by, forgotten_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        entry.id,
        entry.workspaceId,
        entry.ownerId,
        idempotencyKey,
        entry.scope,
        entry.title,
        entry.body,
        JSON.stringify(entry.tags),
        JSON.stringify(entry.facets),
        entry.pinned ? 1 : 0,
        entry.trust,
        entry.sourceRef,
        entry.verifiedAt,
        entry.createdAt,
        entry.updatedAt,
        entry.ttlAt,
        entry.supersededBy,
        entry.forgottenAt,
      );
    this.indexFts(entry);
  }

  put(input: MemoryPutInput): MemoryEntry {
    const workspaceId = validateIdToken("workspaceId", input.workspaceId, "default");
    const idempotencyKey = input.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      const existing = this.db
        .query("SELECT * FROM memory_entries WHERE workspace_id = ? AND idempotency_key = ? LIMIT 1")
        .get(workspaceId, idempotencyKey) as EntryRow | null;
      if (existing) return rowToEntry(existing);
    }
    const now = this.now();
    const entry: MemoryEntry = {
      id: newMemoryId(now),
      workspaceId,
      ownerId: validateIdToken("ownerId", input.ownerId, "operator"),
      scope: parseMemoryScope(input.scope),
      title: validateText("title", input.title, MAX_TITLE_BYTES),
      body: validateText("body", input.body, MAX_BODY_BYTES),
      tags: validateTags(input.tags),
      facets: validateFacets(input.facets, input.taxonomy),
      pinned: input.pinned === true,
      trust: validateTrust(input.trust),
      sourceRef: input.sourceRef?.trim() || null,
      verifiedAt: validateEpoch("verifiedAt", input.verifiedAt) ?? now,
      createdAt: now,
      updatedAt: now,
      ttlAt: validateEpoch("ttlAt", input.ttlAt),
      supersededBy: null,
      forgottenAt: null,
    };
    this.db.transaction(() => this.insert(entry, idempotencyKey))();
    return entry;
  }

  get(id: string): MemoryEntry | null {
    const row = this.row(id);
    return row ? rowToEntry(row) : null;
  }

  private filters(options: MemoryListOptions, alias = "e"): { where: string[]; params: (string | number)[] } {
    const where = [`${alias}.forgotten_at IS NULL`];
    const params: (string | number)[] = [];
    if (options.workspaceId) {
      where.push(`${alias}.workspace_id = ?`);
      params.push(validateIdToken("workspaceId", options.workspaceId, "default"));
    }
    const scopes = [
      ...(options.scope ? [options.scope] : []),
      ...(options.scopes ?? []),
    ].map(parseMemoryScope);
    if (scopes.length > 0) {
      where.push(`${alias}.scope IN (${scopes.map(() => "?").join(", ")})`);
      params.push(...scopes);
    }
    if (!options.includeSuperseded) where.push(`${alias}.superseded_by IS NULL`);
    if (!options.includeExpired) {
      where.push(`(${alias}.ttl_at IS NULL OR ${alias}.ttl_at > ?)`);
      params.push(this.now());
    }
    if (options.pinned) where.push(`${alias}.pinned = 1`);
    return { where, params };
  }

  list(options: MemoryListOptions = {}): MemoryEntry[] {
    const { where, params } = this.filters(options);
    const limit = clampLimit(options.limit, 500);
    return (this.db
      .query(
        `SELECT e.* FROM memory_entries e WHERE ${where.join(" AND ")}
         ORDER BY e.pinned DESC, e.updated_at DESC, e.id DESC LIMIT ?`,
      )
      .all(...params, limit) as EntryRow[]).map(rowToEntry);
  }

  /** Complete enumeration of active entries in a workspace without silent 500-row clipping. */
  listAllActive(options: { workspaceId?: string } = {}): MemoryEntry[] {
    const { where, params } = this.filters({ workspaceId: options.workspaceId ?? "default" });
    return (this.db
      .query(
        `SELECT e.* FROM memory_entries e WHERE ${where.join(" AND ")}
         ORDER BY e.pinned DESC, e.updated_at DESC, e.id DESC`,
      )
      .all(...params) as EntryRow[]).map(rowToEntry);
  }

  queryByScope(options: MemoryScopeQueryOptions): MemoryEntry[] {
    const taxonomy = options.taxonomy ?? DEFAULT_SCOPE_TAXONOMY;
    const parsed = parseScope(options.scopeExpr, taxonomy);
    if (!parsed.ok) {
      const first = parsed.errors[0]!;
      const hint = first.suggestion ? ` Did you mean "${first.suggestion}"?` : "";
      throw new MemoryValidationError("invalid_scope_expr", `${first.message}${hint}`);
    }
    const { where, params } = this.filters({
      workspaceId: options.workspaceId,
      pinned: options.pinned,
      includeSuperseded: options.includeSuperseded,
      includeExpired: options.includeExpired,
    });
    const roleScope = options.roleSlug ? `role:${options.roleSlug.trim().toLowerCase()}` : null;
    const limit = clampLimit(options.limit, 500);
    const matched: MemoryEntry[] = [];
    const pageSize = 500;
    let offset = 0;
    while (matched.length < limit) {
      const rows = this.db
        .query(
          `SELECT e.* FROM memory_entries e WHERE ${where.join(" AND ")}
           ORDER BY e.pinned DESC, e.updated_at DESC, e.id DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, pageSize, offset) as EntryRow[];
      if (rows.length === 0) break;
      for (const row of rows) {
        const entry = rowToEntry(row);
        const directRole = roleScope !== null && entry.scope === roleScope;
        if (directRole || matchScope(parsed.ast, effectiveMemoryFacets(entry), taxonomy)) {
          matched.push(entry);
          if (matched.length >= limit) break;
        }
      }
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    return matched;
  }

  search(query: string, options: MemorySearchOptions = {}): MemorySearchHit[] {
    const match = memoryFtsQuery(query);
    if (!match) throw new MemoryValidationError("empty_query", "memory search needs at least one word.");
    const { where, params } = this.filters(options);
    const limit = clampLimit(options.limit, 100, 20);
    return (this.db
      .query(
        `SELECT e.*, bm25(memory_entries_fts, 0.0, 4.0, 1.0, 2.0, 0.5) AS rank
         FROM memory_entries_fts f JOIN memory_entries e ON e.id = f.entry_id
         WHERE memory_entries_fts MATCH ? AND ${where.join(" AND ")}
         ORDER BY rank ASC, e.pinned DESC, e.updated_at DESC LIMIT ?`,
      )
      .all(match, ...params, limit) as EntryRow[])
      .map((row) => ({ ...rowToEntry(row), rank: row.rank ?? 0 }));
  }

  supersede(oldId: string, input: MemorySupersedeInput): { superseded: MemoryEntry; entry: MemoryEntry } {
    return this.db.transaction(() => {
      const oldRow = this.row(oldId);
      if (!oldRow) throw new MemoryValidationError("not_found", `no memory entry ${oldId}.`);
      const old = rowToEntry(oldRow);
      if (old.forgottenAt !== null) throw new MemoryValidationError("forgotten", `memory entry ${oldId} was forgotten; put a new entry instead.`);
      if (old.supersededBy !== null) {
        throw new MemoryValidationError("already_superseded", `memory entry ${oldId} is already superseded by ${old.supersededBy}; supersede that one.`);
      }
      const now = this.now();
      const entry: MemoryEntry = {
        id: newMemoryId(now),
        workspaceId: old.workspaceId,
        ownerId: old.ownerId,
        scope: old.scope,
        title: validateText("title", input.title, MAX_TITLE_BYTES),
        body: validateText("body", input.body, MAX_BODY_BYTES),
        tags: input.tags === undefined ? old.tags : validateTags(input.tags),
        facets: input.facets === undefined ? old.facets : validateFacets(input.facets, input.taxonomy),
        pinned: input.pinned ?? old.pinned,
        // Preserve prior trust unless explicitly updated so inferred entries never silently promote to explicit.
        trust: input.trust === undefined ? old.trust : validateTrust(input.trust),
        sourceRef: input.sourceRef?.trim() || null,
        verifiedAt: validateEpoch("verifiedAt", input.verifiedAt) ?? now,
        createdAt: now,
        updatedAt: now,
        ttlAt: input.ttlAt === undefined ? old.ttlAt : validateEpoch("ttlAt", input.ttlAt),
        supersededBy: null,
        forgottenAt: null,
      };
      this.insert(entry);
      this.db.query("UPDATE memory_entries SET superseded_by = ?, updated_at = ? WHERE id = ?").run(entry.id, now, oldId);
      return { superseded: { ...old, supersededBy: entry.id, updatedAt: now }, entry };
    })();
  }

  forget(id: string): MemoryEntry {
    return this.db.transaction(() => {
      const row = this.row(id);
      if (!row) throw new MemoryValidationError("not_found", `no memory entry ${id}.`);
      const entry = rowToEntry(row);
      if (entry.forgottenAt !== null) return entry;
      const now = this.now();
      this.db.query("UPDATE memory_entries SET forgotten_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
      this.db.query("DELETE FROM memory_entries_fts WHERE entry_id = ?").run(id);
      return { ...entry, forgottenAt: now, updatedAt: now };
    })();
  }

  /** Every scope that has ever held an entry, so a mirror can be emptied. */
  scopes(): MemoryScope[] {
    return (this.db
      .query("SELECT DISTINCT scope FROM memory_entries ORDER BY scope")
      .all() as { scope: string }[])
      .map((row) => row.scope as MemoryScope);
  }

  renderScopeMarkdown(scope: string): string {
    const parsed = parseMemoryScope(scope);
    const entries = this.list({ scope: parsed, limit: 500 });
    const lines = [`# Scout memory · ${parsed}`, "", `_Mirror of the Scout memory ledger. Edits here are not read back; use \`scout memory\`._`, ""];
    if (entries.length === 0) {
      lines.push("_No active entries._", "");
      return lines.join("\n");
    }
    for (const entry of entries) {
      lines.push(`## ${entry.title}${entry.pinned ? " (pinned)" : ""}`, "");
      const meta = [
        `id \`${entry.id}\``,
        `trust ${entry.trust}`,
        `verified ${new Date(entry.verifiedAt).toISOString()}`,
        ...(entry.sourceRef ? [`source ${entry.sourceRef}`] : []),
        ...(entry.tags.length ? [`tags ${entry.tags.join(", ")}`] : []),
        ...(entry.ttlAt !== null ? [`expires ${new Date(entry.ttlAt).toISOString()}`] : []),
      ];
      lines.push(meta.join(" · "), "", entry.body.trimEnd(), "");
    }
    return lines.join("\n");
  }

  syncMarkdownMirror(dir: string = dirname(this.path)): MemorySyncResult {
    const files: string[] = [];
    for (const scope of this.scopes()) {
      const file = memoryMirrorPath(dir, scope);
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, this.renderScopeMarkdown(scope), "utf8");
      renameSync(tmp, file);
      files.push(file);
    }
    return { dir, files };
  }

  buildHotBlock(options: MemoryHotBlockOptions): MemoryHotBlock {
    const scopes = [...new Set(options.scopes.map(parseMemoryScope))];
    const totalDefault = scopes.reduce((sum, scope) => sum + defaultMemoryHotBlockBytes(scope), 0);
    if (options.maxBytes !== undefined && (!Number.isInteger(options.maxBytes) || options.maxBytes < 0)) {
      throw new MemoryValidationError("invalid_max_bytes", "maxBytes must be a non-negative integer.");
    }
    const maxBytes = options.maxBytes ?? totalDefault;
    const parts: string[] = [];
    const entryIds: string[] = [];
    let used = 0;
    let omitted = 0;
    const append = (text: string): boolean => {
      const size = Buffer.byteLength(text, "utf8");
      if (used + size > maxBytes) return false;
      parts.push(text);
      used += size;
      return true;
    };

    const workspaceId = validateIdToken("workspaceId", options.workspaceId, "default");
    for (const scope of scopes) {
      const entries = this.list({ scope, workspaceId, limit: 200 });
      if (entries.length === 0) continue;
      // Without an explicit cap each scope keeps to its own default budget.
      const scopeCap = options.maxBytes === undefined ? used + defaultMemoryHotBlockBytes(scope) : maxBytes;
      const header = `${parts.length ? "\n" : ""}## Memory · ${scope}\n`;
      if (used + Buffer.byteLength(header, "utf8") > scopeCap || !append(header)) {
        omitted += entries.length;
        continue;
      }
      for (const entry of entries) {
        const line = renderHotLine(entry);
        if (used + Buffer.byteLength(line, "utf8") > scopeCap || !append(line)) {
          omitted += 1;
          continue;
        }
        entryIds.push(entry.id);
      }
    }
    const text = parts.join("");
    return { text, bytes: Buffer.byteLength(text, "utf8"), maxBytes, entryIds, omitted };
  }
}

function renderHotLine(entry: MemoryEntry): string {
  const body = entry.body.replace(/\s+/g, " ").trim();
  const clipped = body.length > HOT_ENTRY_BODY_CHARS ? `${body.slice(0, HOT_ENTRY_BODY_CHARS - 1)}…` : body;
  return `- ${entry.pinned ? "[pinned] " : ""}**${entry.title}**: ${clipped} (${entry.id})\n`;
}

export function memoryMirrorPath(dir: string, scope: MemoryScope): string {
  if (scope === "operator") return join(dir, "operator.md");
  const [kind, name] = scope.split(":") as ["project" | "role", string];
  return join(dir, kind === "project" ? "projects" : "roles", `${name}.md`);
}

function clampLimit(value: number | undefined, max: number, fallback = max): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new MemoryValidationError("invalid_limit", "limit must be a positive integer.");
  return Math.min(value, max);
}

export function openMemoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  return new MemoryStore(options);
}

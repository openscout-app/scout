import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";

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
 * Scoped durable memory that every harness reads and writes through the same
 * API. Operator-owned Markdown files under the memory directory are the
 * truth: one front-matter file per entry. The SQLite + FTS5 database is a
 * cache that `rebuildIndexFromFiles()` reconstructs from those files, so it
 * can be deleted at any time. Through the API a change is a supersession (a
 * new entry plus a pointer from the old one) and removal is a soft delete.
 * Nothing here needs the broker or scoutd.
 */

export const MEMORY_SCOPE_KINDS = ["project", "role", "repo", "workspace", "room"] as const;
export type MemoryScopeKind = (typeof MEMORY_SCOPE_KINDS)[number];
export type MemoryScope = "operator" | `${MemoryScopeKind}:${string}`;
export type MemoryTrust = "explicit" | "receipt" | "inferred";

export const MEMORY_TRUST_LEVELS: readonly MemoryTrust[] = ["explicit", "receipt", "inferred"];
export const MEMORY_DB_ENV = "OPENSCOUT_MEMORY_DB";
export const MEMORY_DIR_ENV = "OPENSCOUT_MEMORY_DIR";
export const MEMORY_ENTRIES_DIRNAME = "entries";
export const MEMORY_LEGACY_DB_FILENAME = "memory.sqlite";
export const MEMORY_LEGACY_MIGRATION_MARKER = "legacy-migration.json";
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

export type MemoryRebuildResult = {
  /** The memory directory, or null for a store with no files (":memory:"). */
  dir: string | null;
  indexed: number;
  skipped: { file: string; reason: string }[];
};

export type MemoryStoreOptions = {
  /** The SQLite cache. Defaults to OPENSCOUT_MEMORY_DB, then <home>/cache/memory/index.sqlite. */
  path?: string;
  /**
   * The directory that holds the Markdown truth. Defaults to
   * OPENSCOUT_MEMORY_DIR, then the directory of an explicit cache path, then
   * <home>/memory. Pass null for a store with no files.
   */
  memoryDir?: string | null;
  /** Export a legacy memory.sqlite found in the memory directory on first open. Default true. */
  autoMigrateLegacy?: boolean;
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
  const match = scope.match(/^(project|role|repo|workspace|room):(.+)$/);
  if (match && SCOPE_NAME.test(match[2]!)) return scope as MemoryScope;
  throw new MemoryValidationError(
    "invalid_scope",
    `invalid memory scope ${JSON.stringify(value)}: use "operator", "project:<slug>", "role:<name>", "repo:<slug>", "workspace:<slug>" or "room:<slug>", where the slug or name is lowercase letters, digits, ".", "_" or "-".`,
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
  return join(resolveOpenScoutHomeForEnv(env), "cache", "memory", "index.sqlite");
}

export function resolveMemoryDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[MEMORY_DIR_ENV]?.trim();
  if (explicit) return explicit;
  return join(resolveOpenScoutHomeForEnv(env), "memory");
}

/** Where the SQLite ledger lived when it was the truth. */
export function resolveLegacyMemoryDbPath(env: Record<string, string | undefined> = process.env): string {
  return join(resolveMemoryDir(env), MEMORY_LEGACY_DB_FILENAME);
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
  } else if (entry.scope.startsWith("project:") || entry.scope.startsWith("repo:")) {
    const repoFacet = normalizeRepoFacet(entry.scope.slice(entry.scope.indexOf(":") + 1));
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
  idempotency_key?: string | null;
  file?: string | null;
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
  file TEXT,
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

const META_SCHEMA = "CREATE TABLE IF NOT EXISTS memory_cache_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";

const SCHEMA_VERSION = 4;

// ── Markdown truth ──────────────────────────────────────────────────────

export type MemoryEntryFile = {
  entry: MemoryEntry;
  idempotencyKey: string | null;
  /** Front-matter keys this version does not own. They survive a rewrite. */
  extra: Record<string, string>;
};

const FRONT_MATTER_KEYS = new Set([
  "id", "scope", "workspace", "owner", "title", "tags", "facets", "pinned", "trust", "sourceRef",
  "idempotencyKey", "verifiedAt", "writtenAt", "updatedAt", "expiresAt", "supersededBy", "forgottenAt",
]);
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Path of an entry's Markdown file, inside the memory directory. */
export function memoryEntryFilePath(dir: string, scope: MemoryScope, id: string): string {
  if (scope === "operator") return join(dir, MEMORY_ENTRIES_DIRNAME, "operator", `${id}.md`);
  const at = scope.indexOf(":");
  return join(dir, MEMORY_ENTRIES_DIRNAME, `${scope.slice(0, at)}s`, scope.slice(at + 1), `${id}.md`);
}

function isoOrNull(value: number | null): string {
  return value === null ? "null" : new Date(value).toISOString();
}

/** Deterministic front-matter Markdown for one entry: the same entry always renders the same bytes. */
export function renderMemoryEntryMarkdown(
  entry: MemoryEntry,
  options: { idempotencyKey?: string | null; extra?: Record<string, string> } = {},
): string {
  const lines = [
    "---",
    `id: ${entry.id}`,
    `scope: ${entry.scope}`,
    `workspace: ${entry.workspaceId}`,
    `owner: ${entry.ownerId}`,
    `title: ${JSON.stringify(entry.title)}`,
    `tags: ${JSON.stringify(entry.tags)}`,
    `facets: ${JSON.stringify(entry.facets)}`,
    `pinned: ${entry.pinned ? "true" : "false"}`,
    `trust: ${entry.trust}`,
    `sourceRef: ${entry.sourceRef === null ? "null" : JSON.stringify(entry.sourceRef)}`,
    `idempotencyKey: ${options.idempotencyKey ? JSON.stringify(options.idempotencyKey) : "null"}`,
    `verifiedAt: ${isoOrNull(entry.verifiedAt)}`,
    `writtenAt: ${isoOrNull(entry.createdAt)}`,
    `updatedAt: ${isoOrNull(entry.updatedAt)}`,
    `expiresAt: ${isoOrNull(entry.ttlAt)}`,
    `supersededBy: ${entry.supersededBy ?? "null"}`,
    `forgottenAt: ${isoOrNull(entry.forgottenAt)}`,
  ];
  for (const key of Object.keys(options.extra ?? {}).sort()) {
    if (!FRONT_MATTER_KEYS.has(key)) lines.push(`${key}: ${options.extra![key]}`);
  }
  lines.push("---", "", entry.body, "");
  return lines.join("\n");
}

function frontMatterValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function fileTime(field: string, value: unknown, fallback: number | null): number | null {
  if (value === undefined || value === null || value === "") return fallback;
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time) || time < 0) {
    throw new MemoryValidationError("invalid_time", `${field} must be an ISO-8601 time or epoch milliseconds.`);
  }
  return Math.floor(time);
}

function fileStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  return [];
}

function fileText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

/**
 * Read one entry file. Values are JSON where they parse as JSON and plain
 * text otherwise, so a hand-edited `title: Prefers bun` works. `fallbackTime`
 * stands in for a missing writtenAt (callers pass the file's mtime).
 */
export function parseMemoryEntryMarkdown(text: string, fallbackTime = 0): MemoryEntryFile {
  const source = text.replace(/\r\n/g, "\n");
  if (!source.startsWith("---\n")) {
    throw new MemoryValidationError("invalid_entry_file", "memory entry file must start with a --- front-matter block.");
  }
  let end = source.indexOf("\n---\n", 3);
  let bodyStart = end + 5;
  if (end === -1 && source.endsWith("\n---")) {
    end = source.length - 4;
    bodyStart = source.length;
  }
  if (end === -1) {
    throw new MemoryValidationError("invalid_entry_file", "memory entry file has no closing --- line.");
  }
  const fields = new Map<string, unknown>();
  const extra: Record<string, string> = {};
  for (const line of source.slice(4, end).split("\n")) {
    const at = line.indexOf(":");
    if (at <= 0 || line.trimStart().startsWith("#")) continue;
    const key = line.slice(0, at).trim();
    const raw = line.slice(at + 1).trim();
    if (FRONT_MATTER_KEYS.has(key)) fields.set(key, frontMatterValue(raw));
    else extra[key] = raw;
  }
  let body = source.slice(bodyStart);
  if (body.startsWith("\n")) body = body.slice(1);
  if (body.endsWith("\n")) body = body.slice(0, -1);

  const id = fileText(fields.get("id"));
  if (!id || !ENTRY_ID.test(id)) {
    throw new MemoryValidationError("invalid_entry_file", "memory entry file needs an id of letters, digits, _ or -.");
  }
  const title = fileText(fields.get("title"));
  if (!title) throw new MemoryValidationError("missing_title", "memory entry file needs a title.");
  const createdAt = fileTime("writtenAt", fields.get("writtenAt"), fallbackTime)!;
  const entry: MemoryEntry = {
    id,
    workspaceId: validateIdToken("workspaceId", fileText(fields.get("workspace")) ?? undefined, "default"),
    ownerId: validateIdToken("ownerId", fileText(fields.get("owner")) ?? undefined, "operator"),
    scope: parseMemoryScope(String(fields.get("scope") ?? "")),
    title,
    body,
    tags: fileStrings(fields.get("tags")),
    facets: fileStrings(fields.get("facets")),
    pinned: fields.get("pinned") === true || fields.get("pinned") === "true",
    trust: validateTrust(fileText(fields.get("trust")) ?? undefined),
    sourceRef: fileText(fields.get("sourceRef")),
    verifiedAt: fileTime("verifiedAt", fields.get("verifiedAt"), createdAt)!,
    createdAt,
    updatedAt: fileTime("updatedAt", fields.get("updatedAt"), createdAt)!,
    ttlAt: fileTime("expiresAt", fields.get("expiresAt"), null),
    supersededBy: fileText(fields.get("supersededBy")),
    forgottenAt: fileTime("forgottenAt", fields.get("forgottenAt"), null),
  };
  return { entry, idempotencyKey: fileText(fields.get("idempotencyKey")), extra };
}

type EntryFileStat = { file: string; size: number; mtimeMs: number };
type FilesSignature = { count: number; size: number; mtimeMs: number };

function walkEntryFiles(root: string): EntryFileStat[] {
  const out: EntryFileStat[] = [];
  const visit = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const file = join(dir, name);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (stat.isDirectory()) visit(file);
      else if (name.endsWith(".md")) out.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };
  visit(root);
  return out;
}

function signatureOf(files: EntryFileStat[]): FilesSignature {
  return files.reduce<FilesSignature>(
    (sig, f) => ({ count: sig.count + 1, size: sig.size + f.size, mtimeMs: Math.max(sig.mtimeMs, f.mtimeMs) }),
    { count: 0, size: 0, mtimeMs: 0 },
  );
}

function writeFileAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

type SqliteDatabase = Database & {
  transaction<TArgs extends unknown[], TResult>(callback: (...args: TArgs) => TResult): (...args: TArgs) => TResult;
};

export class MemoryStore {
  /** The SQLite cache. */
  readonly path: string;
  /** The directory that holds the Markdown truth, or null for a store with no files. */
  readonly dir: string | null;
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    const env = options.env ?? process.env;
    const explicitDb = options.path ?? (env[MEMORY_DB_ENV]?.trim() || undefined);
    this.path = explicitDb ?? resolveMemoryDbPath(env);
    const envDir = env[MEMORY_DIR_ENV]?.trim();
    this.dir = options.memoryDir !== undefined
      ? options.memoryDir
      : envDir
        ? envDir
        : this.path === ":memory:"
          ? null
          : explicitDb
            ? dirname(this.path)
            : resolveMemoryDir(env);
    this.now = options.now ?? Date.now;
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    this.db = new Database(this.path, { create: true }) as SqliteDatabase;
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.migrate();
    if (this.dir !== null) this.reconcileWithFiles(options.autoMigrateLegacy !== false);
  }

  private meta(key: string): string | null {
    const row = this.db.query("SELECT value FROM memory_cache_meta WHERE key = ?").get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .query("INSERT INTO memory_cache_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  private storedSignature(): FilesSignature {
    try {
      const parsed = JSON.parse(this.meta("files_signature") ?? "") as FilesSignature;
      if (typeof parsed.count === "number" && typeof parsed.size === "number" && typeof parsed.mtimeMs === "number") return parsed;
    } catch {
      // fall through
    }
    return { count: 0, size: 0, mtimeMs: 0 };
  }

  /**
   * Bring the cache in line with the files on open. A database that predates
   * Markdown truth first writes a file for every row that has none, so no
   * row is lost. Then the cache is rebuilt when the files changed behind it.
   */
  private reconcileWithFiles(autoMigrateLegacy: boolean): void {
    const dir = this.dir!;
    if (this.meta("truth") !== "markdown") {
      const rows = this.db.query("SELECT * FROM memory_entries").all() as EntryRow[];
      for (const row of rows) {
        if (row.file && existsSync(join(dir, row.file))) continue;
        const file = this.writeEntryFile(rowToEntry(row), row.idempotency_key ?? null, null);
        this.db.query("UPDATE memory_entries SET file = ? WHERE id = ?").run(file, row.id);
      }
      this.setMeta("truth", "markdown");
    }
    const legacy = join(dir, MEMORY_LEGACY_DB_FILENAME);
    if (
      autoMigrateLegacy
      && legacy !== this.path
      && existsSync(legacy)
      && !existsSync(join(dir, MEMORY_LEGACY_MIGRATION_MARKER))
    ) {
      try {
        migrateLegacyMemorySqlite({ legacyPath: legacy, memoryDir: dir, dryRun: false, now: this.now });
      } catch {
        // The legacy ledger stays where it is; the operator can run the migration by hand.
      }
    }
    const actual = signatureOf(walkEntryFiles(join(dir, MEMORY_ENTRIES_DIRNAME)));
    const stored = this.storedSignature();
    if (actual.count !== stored.count || actual.size !== stored.size || actual.mtimeMs !== stored.mtimeMs) {
      this.rebuildIndexFromFiles();
    }
  }

  /**
   * Write an entry's Markdown file, the truth, before the cache row changes.
   * Returns the path inside the memory directory, or null for a store with
   * no files.
   */
  private writeEntryFile(entry: MemoryEntry, idempotencyKey: string | null, knownFile: string | null): string | null {
    if (this.dir === null) return null;
    const rel = knownFile ?? relative(this.dir, memoryEntryFilePath(this.dir, entry.scope, entry.id));
    const file = join(this.dir, rel);
    let extra: Record<string, string> = {};
    let oldSize = 0;
    let existed = false;
    if (existsSync(file)) {
      existed = true;
      oldSize = statSync(file).size;
      try {
        extra = parseMemoryEntryMarkdown(readFileSync(file, "utf8")).extra;
      } catch {
        extra = {};
      }
    }
    writeFileAtomic(file, renderMemoryEntryMarkdown(entry, { idempotencyKey, extra }));
    const stat = statSync(file);
    const sig = this.storedSignature();
    this.setMeta("files_signature", JSON.stringify({
      count: sig.count + (existed ? 0 : 1),
      size: sig.size + stat.size - oldSize,
      mtimeMs: Math.max(sig.mtimeMs, stat.mtimeMs),
    } satisfies FilesSignature));
    return rel;
  }

  /**
   * Drop every cache row and index the Markdown files again. The files are
   * the truth: an entry with no file is gone, and an edited file wins. A
   * file that does not parse is skipped and reported, never deleted.
   */
  rebuildIndexFromFiles(): MemoryRebuildResult {
    if (this.dir === null) return { dir: null, indexed: 0, skipped: [] };
    const dir = this.dir;
    const files = walkEntryFiles(join(dir, MEMORY_ENTRIES_DIRNAME));
    const skipped: MemoryRebuildResult["skipped"] = [];
    const parsed: { file: string; value: MemoryEntryFile }[] = [];
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (const stat of files) {
      const rel = relative(dir, stat.file);
      try {
        const value = parseMemoryEntryMarkdown(readFileSync(stat.file, "utf8"), Math.floor(stat.mtimeMs));
        if (ids.has(value.entry.id)) {
          skipped.push({ file: rel, reason: `duplicate id ${value.entry.id}` });
          continue;
        }
        ids.add(value.entry.id);
        const key = value.idempotencyKey ? `${value.entry.workspaceId}\u0000${value.idempotencyKey}` : null;
        if (key !== null && keys.has(key)) value.idempotencyKey = null;
        else if (key !== null) keys.add(key);
        parsed.push({ file: rel, value });
      } catch (error) {
        skipped.push({ file: rel, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    this.db.transaction(() => {
      this.db.exec("DELETE FROM memory_entries; DELETE FROM memory_entries_fts;");
      for (const { file, value } of parsed) this.insert(value.entry, value.idempotencyKey, file);
      this.setMeta("truth", "markdown");
      this.setMeta("files_signature", JSON.stringify(signatureOf(files)));
    })();
    return { dir, indexed: parsed.length, skipped };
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
      this.db.exec(META_SCHEMA);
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
        if (!cols.has("file")) {
          this.db.exec("ALTER TABLE memory_entries ADD COLUMN file TEXT");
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
    // A forgotten entry keeps its row and its file but leaves the search index.
    if (entry.forgottenAt !== null) return;
    const searchableTags = [...entry.tags, ...entry.facets].join(" ");
    this.db
      .query("INSERT INTO memory_entries_fts (entry_id, title, body, tags, scope) VALUES (?, ?, ?, ?, ?)")
      .run(entry.id, entry.title, entry.body, searchableTags, entry.scope);
  }

  /** Write the file, then the cache row. */
  private persist(entry: MemoryEntry, idempotencyKey: string | null = null): void {
    this.insert(entry, idempotencyKey, this.writeEntryFile(entry, idempotencyKey, null));
  }

  private insert(entry: MemoryEntry, idempotencyKey: string | null, file: string | null): void {
    this.db
      .query(`INSERT INTO memory_entries
        (id, workspace_id, owner_id, idempotency_key, file, scope, title, body, tags, facets, pinned, trust, source_ref, verified_at, created_at, updated_at, ttl_at, superseded_by, forgotten_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        entry.id,
        entry.workspaceId,
        entry.ownerId,
        idempotencyKey,
        file,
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
    this.db.transaction(() => this.persist(entry, idempotencyKey))();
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
         ORDER BY rank ASC, e.pinned DESC, e.updated_at DESC, e.id DESC LIMIT ?`,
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
      this.persist(entry);
      const superseded: MemoryEntry = { ...old, supersededBy: entry.id, updatedAt: now };
      const file = this.writeEntryFile(superseded, oldRow.idempotency_key ?? null, oldRow.file ?? null);
      this.db.query("UPDATE memory_entries SET superseded_by = ?, updated_at = ?, file = ? WHERE id = ?").run(entry.id, now, file, oldId);
      return { superseded, entry };
    })();
  }

  forget(id: string): MemoryEntry {
    return this.db.transaction(() => {
      const row = this.row(id);
      if (!row) throw new MemoryValidationError("not_found", `no memory entry ${id}.`);
      const entry = rowToEntry(row);
      if (entry.forgottenAt !== null) return entry;
      const now = this.now();
      const forgotten: MemoryEntry = { ...entry, forgottenAt: now, updatedAt: now };
      const file = this.writeEntryFile(forgotten, row.idempotency_key ?? null, row.file ?? null);
      this.db.query("UPDATE memory_entries SET forgotten_at = ?, updated_at = ?, file = ? WHERE id = ?").run(now, now, file, id);
      this.db.query("DELETE FROM memory_entries_fts WHERE entry_id = ?").run(id);
      return forgotten;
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
    const lines = [`# Scout memory · ${parsed}`, "", `_Per-scope digest of Scout memory. Edits here are not read back; edit the entry files under \`${MEMORY_ENTRIES_DIRNAME}/\` or use \`scout memory\`._`, ""];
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

  syncMarkdownMirror(dir: string = this.dir ?? dirname(this.path)): MemorySyncResult {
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
  const at = scope.indexOf(":");
  return join(dir, `${scope.slice(0, at)}s`, `${scope.slice(at + 1)}.md`);
}

function clampLimit(value: number | undefined, max: number, fallback = max): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new MemoryValidationError("invalid_limit", "limit must be a positive integer.");
  return Math.min(value, max);
}

export function openMemoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  return new MemoryStore(options);
}

// ── Legacy SQLite ledger ────────────────────────────────────────────────

export type LegacyMemoryMigrationOptions = {
  /** Preview only: read the legacy rows and report, write nothing. Default true. */
  dryRun?: boolean;
  /** Defaults to memory.sqlite inside the memory directory. */
  legacyPath?: string;
  memoryDir?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export type LegacyMemoryMigrationItem = {
  id: string;
  scope: string;
  title: string;
  /** Path inside the memory directory, or null when the row cannot be exported. */
  file: string | null;
  action: "write" | "skip";
  reason?: string;
};

export type LegacyMemoryMigrationResult = {
  dryRun: boolean;
  legacyPath: string;
  memoryDir: string;
  /** False when there is no legacy database to read. */
  found: boolean;
  total: number;
  written: number;
  skipped: number;
  items: LegacyMemoryMigrationItem[];
  /** The marker written on apply, or null. */
  markerPath: string | null;
};

/**
 * Export the rows of a legacy memory.sqlite, from when SQLite was the truth,
 * to Markdown entry files. Every row is exported: active, superseded,
 * expired and forgotten, with its original id, times and source ref, plus a
 * `migratedFrom` provenance line. A file that already exists is left alone,
 * so a second run changes nothing. The legacy database is opened read-only
 * and is never deleted or modified: it stays in place as the backup, and a
 * marker beside it records the run. Reopen the store (or call
 * `rebuildIndexFromFiles()`) to index what was written.
 */
export function migrateLegacyMemorySqlite(options: LegacyMemoryMigrationOptions = {}): LegacyMemoryMigrationResult {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun !== false;
  const memoryDir = options.memoryDir ?? resolveMemoryDir(env);
  const legacyPath = options.legacyPath ?? join(memoryDir, MEMORY_LEGACY_DB_FILENAME);
  const result: LegacyMemoryMigrationResult = {
    dryRun, legacyPath, memoryDir, found: false, total: 0, written: 0, skipped: 0, items: [], markerPath: null,
  };
  if (!existsSync(legacyPath)) return result;
  result.found = true;

  let rows: EntryRow[] = [];
  const legacy = new Database(legacyPath, { readonly: true });
  try {
    const hasTable = legacy
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'")
      .get() !== null;
    if (hasTable) rows = legacy.query("SELECT * FROM memory_entries ORDER BY created_at ASC, id ASC").all() as EntryRow[];
  } finally {
    legacy.close();
  }

  result.total = rows.length;
  for (const row of rows) {
    const item: LegacyMemoryMigrationItem = { id: row.id, scope: row.scope, title: row.title, file: null, action: "skip" };
    result.items.push(item);
    let entry: MemoryEntry;
    try {
      entry = rowToEntry(row);
      parseMemoryScope(entry.scope);
      if (!ENTRY_ID.test(entry.id)) throw new MemoryValidationError("invalid_entry_file", `id ${JSON.stringify(entry.id)} cannot name a file.`);
    } catch (error) {
      item.reason = error instanceof Error ? error.message : String(error);
      result.skipped += 1;
      continue;
    }
    const file = memoryEntryFilePath(memoryDir, entry.scope, entry.id);
    item.file = relative(memoryDir, file);
    if (existsSync(file)) {
      item.reason = "file already exists";
      result.skipped += 1;
      continue;
    }
    item.action = "write";
    result.written += 1;
    if (dryRun) continue;
    writeFileAtomic(file, renderMemoryEntryMarkdown(entry, {
      idempotencyKey: row.idempotency_key ?? null,
      extra: { migratedFrom: "legacy-sqlite" },
    }));
  }

  if (!dryRun) {
    const markerPath = join(memoryDir, MEMORY_LEGACY_MIGRATION_MARKER);
    writeFileAtomic(markerPath, `${JSON.stringify({
      migratedAt: new Date((options.now ?? Date.now)()).toISOString(),
      source: basename(legacyPath),
      total: result.total,
      written: result.written,
      skipped: result.skipped,
      note: "The legacy database was read, not changed. It stays as the backup; the Markdown files are now the truth.",
    }, null, 2)}\n`);
    result.markerPath = markerPath;
  }
  return result;
}

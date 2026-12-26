import fs, { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { MemoryLedger, type MemoryMutation } from "./ledger.js";
export type { MemoryMutation } from "./ledger.js";
import { Database } from "bun:sqlite";

import {
  DEFAULT_SCOPE_TAXONOMY,
  canonicalizeFacets,
  isMemoryRadarScope,
  matchScope,
  normalizeRepoFacet,
  normalizeSlugSegment,
  parseScope,
  type ScopeTaxonomy,
} from "@openscout/protocol";

import { isCodingAgentHost } from "../coding-agent-host.js";
import { ftsRowidForChunk as ftsRowidForId } from "../knowledge/chunk-fts-rowid.js";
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

/** Authority comes from the trusted adapter, never from entry fields or the owner. */
export type MemoryWriter =
  | { kind: "operator" }
  | { kind: "agent" }
  | { kind: "flight"; agentId: string; flightId: string };

type MemoryWriters = Partial<Record<"created" | "superseded" | "forgotten", MemoryWriter>>;

export type MemoryEntry = {
  /** Missing operations predate attribution. Never infer their author. */
  writers?: MemoryWriters;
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
  sensitive?: boolean;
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
  sensitive?: boolean;
  ifRevision?: string;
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
  /** Trusted process boundary only. Unidentified runtime callers are agents. */
  writer?: MemoryWriter;
  /** The SQLite cache. Defaults to OPENSCOUT_MEMORY_DB, then <home>/cache/memory/index.sqlite. */
  path?: string;
  /**
   * The directory that holds the Markdown truth. Defaults to
   * OPENSCOUT_MEMORY_DIR, then the directory of an explicit cache path, then
   * <home>/memory. Pass null for a store with no files.
   */
  memoryDir?: string | null;
  /** Build a private, disposable index of the same Markdown directory. */
  ephemeralIndex?: boolean;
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

const PROJECT_SCOPE = /^project:[a-z0-9][a-z0-9._-]{0,99}$/;
const MAX_TITLE_BYTES = 512;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
const HOT_ENTRY_BODY_CHARS = 280;

export function parseMemoryScope(value: string): MemoryScope {
  if (value === "operator" || isMemoryRadarScope(value)) return value;
  if (typeof value === "string" && PROJECT_SCOPE.test(value) && !value.includes("..")) return value as MemoryScope;
  throw new MemoryValidationError(
    "invalid_scope",
    `invalid memory scope ${JSON.stringify(value)}: use "operator", "project:<slug>", "role:<name>", "repo:<slug>", "repo:<owner>/<name>", "workspace:<slug>" or "room:<slug>", where the slug or name is lowercase letters, digits, ".", "_" or "-".`,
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
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > maxBytes) {
    throw new MemoryValidationError(`${field}_too_large`,
      `Memory ${field} is ${bytes} UTF-8 bytes; shorten it to at most ${maxBytes} bytes.`);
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
  writers?: string | null;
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

/** Signals can deny operator authority, never establish a verified identity.
 * Even a malformed or expired reply context disqualifies an operator claim. */
export function hasMemoryAgentContext(env: Record<string, string | undefined>): boolean {
  return isCodingAgentHost(env) || Boolean(env.AI_AGENT || env.AGENT)
    || Object.keys(env).some(key => /^OPENSCOUT_(AGENT|MANAGED_AGENT|HARNESS|SESSION|FLIGHT|TURN|REPLY|CREW_ROLE)(_|$)/.test(key));
}

function canonicalWriter(value: unknown): MemoryWriter {
  if (value && typeof value === "object" && "kind" in value) {
    if (value.kind === "operator" || value.kind === "agent") return { kind: value.kind };
    if (value.kind === "flight" && "agentId" in value && "flightId" in value
      && typeof value.agentId === "string" && value.agentId && typeof value.flightId === "string" && value.flightId) {
      return { kind: "flight", agentId: value.agentId, flightId: value.flightId };
    }
  }
  throw new MemoryValidationError("invalid_writer", "Invalid memory writer.");
}

function parseWriters(value: unknown): MemoryWriters {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MemoryValidationError("invalid_writer", "Expected a memory writers object.");
  }
  const writers: MemoryWriters = {};
  for (const key of ["created", "superseded", "forgotten"] as const) {
    if (Object.hasOwn(value, key)) writers[key] = canonicalWriter((value as MemoryWriters)[key]);
  }
  return writers;
}

function rowToEntry(row: EntryRow): MemoryEntry {
  return {
    id: row.id,
    ...(row.writers ? { writers: parseWriters(JSON.parse(row.writers)) } : {}),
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
  writers TEXT,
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

/** Radar rank. The query and its index must spell this the same way. */
const RADAR_TRUST_RANK = "CASE trust WHEN 'explicit' THEN 0 WHEN 'receipt' THEN 1 ELSE 2 END";

/**
 * Every list ends its order on id, so each index does too. These are added on
 * open and not through SCHEMA_VERSION: an older Scout refuses a newer version,
 * and an index changes nothing it reads.
 */
const PAGE_INDEXES = {
  memory_entries_scope_order_idx: "memory_entries (scope, pinned DESC, updated_at DESC, id DESC)",
  memory_entries_workspace_order_idx: "memory_entries (workspace_id, pinned DESC, updated_at DESC, id DESC)",
  memory_entries_radar_idx: `memory_entries (scope, (${RADAR_TRUST_RANK}), updated_at DESC, id)
    WHERE forgotten_at IS NULL AND superseded_by IS NULL`,
} as const;

/** Prefixes of the indexes above. */
const SUPERSEDED_INDEXES = ["memory_entries_scope_idx", "memory_entries_workspace_idx"] as const;

const META_SCHEMA = "CREATE TABLE IF NOT EXISTS memory_cache_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";

const SCHEMA_VERSION = 5;

/** How long an open store trusts its cache before it looks at the files again. */
const REFRESH_INTERVAL_MS = 1000;

// ── Markdown truth ──────────────────────────────────────────────────────

export type MemoryEntryFile = {
  entry: MemoryEntry;
  idempotencyKey: string | null;
  /** Front-matter keys this version does not own. They survive a rewrite. */
  extra: Record<string, string>;
};

const FRONT_MATTER_KEYS = new Set([
  "writers", "id", "scope", "workspace", "owner", "title", "tags", "facets", "pinned", "trust", "sourceRef",
  "idempotencyKey", "verifiedAt", "writtenAt", "updatedAt", "expiresAt", "supersededBy", "forgottenAt",
]);
/** Plain identifiers: `workspace: 1.10` is the text 1.10, not the number 1.1. */
const FRONT_MATTER_TEXT_KEYS = new Set(["id", "scope", "workspace", "owner", "trust", "supersededBy"]);
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function validateEntryId(id: unknown, field = "id"): asserts id is string {
  if (typeof id !== "string" || !ENTRY_ID.test(id)) {
    throw new MemoryValidationError("invalid_entry_file", `${field} must name a memory entry.`);
  }
}

function memoryScopePath(scope: MemoryScope): string {
  scope = parseMemoryScope(scope);
  if (scope === "operator") return scope;
  const at = scope.indexOf(":");
  const name = scope.slice(at + 1);
  // No flat slug starts with "_". Even owner.md or a repo named <entry-id>.md
  // cannot collide with a flat mirror or entry file.
  if (name.includes("/")) return join("repos", "_nested", ...name.split("/"));
  return join(`${scope.slice(0, at)}s`, name);
}

/** Path of an entry's Markdown file, inside the memory directory. */
export function memoryEntryFilePath(dir: string, scope: MemoryScope, id: string): string {
  validateEntryId(id);
  return join(dir, MEMORY_ENTRIES_DIRNAME, memoryScopePath(scope), `${id}.md`);
}

export function memoryMirrorPath(dir: string, scope: MemoryScope): string {
  return join(dir, `${memoryScopePath(scope)}.md`);
}

function validateExtra(key: string, value: string, count: number): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key === "__proto__" || FRONT_MATTER_KEYS.has(key)
    || typeof value !== "string" || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new MemoryValidationError("invalid_entry_file", "Expected a non-core identifier and single-line front-matter value.");
  }
  if (count > 32 || Buffer.byteLength(value, "utf8") > 1024) {
    throw new MemoryValidationError("invalid_entry_file", "Expected at most 32 extra fields of up to 1024 bytes each.");
  }
}

function isoOrNull(value: number | null): string {
  if (value === null) return "null";
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new MemoryValidationError("invalid_time", "Expected a non-negative memory timestamp.");
  }
  const date = new Date(value);
  // Legacy ledgers allow epoch milliseconds beyond the ISO date range.
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
}

/** Deterministic front-matter Markdown for one entry: the same entry always renders the same bytes. */
export function renderMemoryEntryMarkdown(
  entry: MemoryEntry,
  options: { idempotencyKey?: string | null; extra?: Record<string, string> } = {},
): string {
  validateEntryId(entry.id);
  if (entry.supersededBy !== null) validateEntryId(entry.supersededBy, "supersededBy");
  const lines = [
    "---",
    `id: ${entry.id}`,
    `scope: ${parseMemoryScope(entry.scope)}`,
    `workspace: ${validateIdToken("workspaceId", entry.workspaceId, "default")}`,
    `owner: ${validateIdToken("ownerId", entry.ownerId, "operator")}`,
    ...(entry.writers ? [`writers: ${JSON.stringify(parseWriters(entry.writers))}`] : []),
    `title: ${JSON.stringify(entry.title)}`,
    `tags: ${JSON.stringify(entry.tags)}`,
    `facets: ${JSON.stringify(entry.facets)}`,
    `pinned: ${entry.pinned ? "true" : "false"}`,
    `trust: ${validateTrust(entry.trust)}`,
    `sourceRef: ${entry.sourceRef === null ? "null" : JSON.stringify(entry.sourceRef)}`,
    `idempotencyKey: ${options.idempotencyKey ? JSON.stringify(options.idempotencyKey) : "null"}`,
    `verifiedAt: ${isoOrNull(entry.verifiedAt)}`,
    `writtenAt: ${isoOrNull(entry.createdAt)}`,
    `updatedAt: ${isoOrNull(entry.updatedAt)}`,
    `expiresAt: ${isoOrNull(entry.ttlAt)}`,
    `supersededBy: ${entry.supersededBy === "null" ? '"null"' : entry.supersededBy ?? "null"}`,
    `forgottenAt: ${isoOrNull(entry.forgottenAt)}`,
  ];
  const extra = options.extra ?? {};
  const keys = Object.keys(extra).sort();
  for (const key of keys) {
    const value = extra[key]!;
    validateExtra(key, value, keys.length);
    lines.push(`${key}: ${value}`);
  }
  lines.push("---", "", entry.body, "");
  return lines.join("\n");
}

/** Fingerprint the public entry, not file formatting, private keys or the cache timestamp. */
export function memoryEntryRevision(entry: MemoryEntry): string {
  return createHash("sha256").update(renderMemoryEntryMarkdown(entry)).digest("hex");
}

function checkRevision(entry: MemoryEntry, expected?: string): void {
  if (expected !== undefined && expected !== memoryEntryRevision(entry)) {
    throw new MemoryValidationError("revision_conflict", `Memory entry ${entry.id} changed; read it again and review before retrying.`);
  }
}

function frontMatterValue(key: string, raw: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  return FRONT_MATTER_TEXT_KEYS.has(key) && value !== null && typeof value !== "string" ? raw : value;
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
  const extra: Record<string, string> = Object.create(null);
  let extraCount = 0;
  for (const line of source.slice(4, end).split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const at = line.indexOf(":");
    if (at <= 0) throw new MemoryValidationError("invalid_entry_file", "Expected a front-matter key and value.");
    const key = line.slice(0, at).trim();
    if (!FRONT_MATTER_KEYS.has(key)) {
      // Exclude the single separator space emitted by the renderer.
      const value = line.slice(at + 1).replace(/^ /, "");
      validateExtra(line.slice(0, at), value, ++extraCount);
      extra[key] = value.trim();
      continue;
    }
    if (fields.has(key)) throw new MemoryValidationError("invalid_entry_file", `Duplicate front-matter key: ${key}.`);
    const raw = line.slice(at + 1).trim();
    // Bare identity tokens are strings even when they look like JSON (null, 1e3).
    if (["id", "workspace", "owner"].includes(key) && !raw.startsWith('"')) fields.set(key, raw);
    else if (key === "supersededBy" && raw === "") fields.set(key, null);
    else fields.set(key, frontMatterValue(key, raw));
  }
  let body = source.slice(bodyStart);
  if (body.startsWith("\n")) body = body.slice(1);
  if (body.endsWith("\n")) body = body.slice(0, -1);

  const id = fileText(fields.get("id")) ?? "";
  validateEntryId(id);
  const supersededBy = fields.get("supersededBy") ?? null;
  if (supersededBy !== null) validateEntryId(supersededBy, "supersededBy");
  const title = fileText(fields.get("title"));
  if (!title) throw new MemoryValidationError("missing_title", "memory entry file needs a title.");
  const createdAt = fileTime("writtenAt", fields.get("writtenAt"), fallbackTime)!;
  const entry: MemoryEntry = {
    id,
    ...(fields.has("writers") ? { writers: parseWriters(fields.get("writers")) } : {}),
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
    supersededBy,
    forgottenAt: fileTime("forgottenAt", fields.get("forgottenAt"), null),
  };
  return { entry, idempotencyKey: fileText(fields.get("idempotencyKey")), extra };
}

type EntryFileStat = { file: string; size: number; mtimeMs: number };

function checkMemoryDir(dir: string) {
  const stat = lstatSync(resolve(dir), { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new MemoryValidationError("invalid_entry_file", "Expected a directory, not a link or file.");
  return stat;
}

// A cached filename must stay inside entries, including after a directory
// is replaced by a link between indexing and a later rewrite.
function checkEntryPath(dir: string, file: string) {
  checkMemoryDir(dir);
  return checkMemoryPath(join(dir, MEMORY_ENTRIES_DIRNAME), file);
}

/** Check the root and every existing component, including dangling links and special files. */
function checkMemoryPath(root: string, file: string) {
  const rel = relative(root, file);
  const parts = rel.split(sep);
  if (!rel || isAbsolute(rel) || parts[0] === "..") {
    throw new MemoryValidationError("invalid_entry_file", "Path is outside the memory directory.");
  }
  let current = resolve(root);
  for (const part of parts) {
    if (!checkMemoryDir(current)) return undefined;
    current = join(current, part);
  }
  const stat = lstatSync(current, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new MemoryValidationError("invalid_entry_file", "Expected a regular memory file.");
  return stat;
}

function walkEntryFiles(memoryDir: string): EntryFileStat[] {
  checkMemoryDir(memoryDir);
  const root = join(memoryDir, MEMORY_ENTRIES_DIRNAME);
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
        stat = lstatSync(file);
      } catch {
        continue;
      }
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile() && name.endsWith(".md")) out.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) visit(root);
  return out;
}

function readEntryFiles(dir: string) {
  const files = walkEntryFiles(dir);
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
  return { files, parsed, skipped };
}

/** Offline upkeep needs tombstones too. Use the rebuild parser without opening a cache. */
export function readMemoryScopeFiles(dir: string, scope: MemoryScope): MemoryEntry[] {
  return readEntryFiles(dir).parsed.flatMap(({ value }) => value.entry.scope === scope ? [value.entry] : []);
}

/** One file's share of the digest. XOR adds or removes it, so a write need not walk the tree. */
function fileToken(rel: string, stat: { size: number; mtimeMs: number }): bigint {
  const hash = createHash("sha256").update(`${rel}\0${stat.size}\0${stat.mtimeMs}`).digest("hex");
  return BigInt(`0x${hash.slice(0, 32)}`);
}

function digestOf(dir: string, files: EntryFileStat[]): string {
  return files.reduce((digest, f) => digest ^ fileToken(relative(dir, f.file), f), 0n).toString(16);
}

/** Memory problems go to stderr: stdout can be an MCP stream or JSON output. */
function warnMemory(message: string): void {
  process.stderr.write(`scout memory: ${message}\n`);
}

function writeFileAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

type SqliteDatabase = Database & {
  transaction<TArgs extends unknown[], TResult>(callback: (...args: TArgs) => TResult):
    ((...args: TArgs) => TResult) & { immediate: (...args: TArgs) => TResult };
};

/** busy_timeout does not cover the switch to WAL, so two first opens can collide here. */
function enableWal(db: Database): void {
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      if (!/locked|busy/i.test(String(error)) || performance.now() > deadline) throw error;
      Bun.sleepSync(10);
    }
  }
}

export class MemoryStore {
  /** The SQLite cache. */
  readonly path: string;
  /** The directory that holds the Markdown truth, or null for a store with no files. */
  readonly dir: string | null;
  private readonly db: SqliteDatabase;
  private readonly now: () => number;
  private refreshedAt = 0;
  private readonly writer: MemoryWriter;

  constructor(options: MemoryStoreOptions = {}) {
    const env = options.env ?? process.env;
    const writer = canonicalWriter(options.writer ?? { kind: "agent" });
    this.writer = writer.kind === "operator" && hasMemoryAgentContext(env)
      ? Object.freeze({ kind: "agent" })
      : Object.freeze(writer);
    const explicitDb = options.path ?? (env[MEMORY_DB_ENV]?.trim() || undefined);
    const cachePath = explicitDb ?? resolveMemoryDbPath(env);
    this.path = options.ephemeralIndex ? ":memory:" : cachePath;
    const envDir = env[MEMORY_DIR_ENV]?.trim();
    this.dir = options.memoryDir !== undefined
      ? options.memoryDir
      : envDir
        ? envDir
        : cachePath === ":memory:"
          ? null
          : explicitDb
            ? dirname(cachePath)
            : resolveMemoryDir(env);
    this.now = options.now ?? Date.now;
    if (this.dir !== null) checkMemoryDir(this.dir);
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    this.db = new Database(this.path, { create: true }) as SqliteDatabase;
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.path !== ":memory:") {
      enableWal(this.db);
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    try {
      this.migrate();
      this.ensurePageIndexes();
      if (this.dir !== null) this.reconcileWithFiles(!options.ephemeralIndex && options.autoMigrateLegacy !== false);
    } catch (error) {
      this.db.close();
      throw error;
    }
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

  /**
   * Run a change with the write lock held from the start. The files are
   * written inside it, so two writers never interleave, and a writer that
   * cannot get the lock fails before it has written a file.
   */
  private write<T>(change: () => T): T {
    return this.db.transaction(change).immediate();
  }

  /**
   * Bring the cache in line with the files on open. A database that predates
   * Markdown truth first writes a file for every row that has none, so no
   * row is lost. Then the cache is rebuilt when the files changed behind it.
   */
  private reconcileWithFiles(autoMigrateLegacy: boolean): void {
    const dir = this.dir!;
    if (this.meta("truth") !== "markdown") {
      this.write(() => {
        if (this.meta("truth") === "markdown") return;
        const rows = this.db.query("SELECT * FROM memory_entries").all() as EntryRow[];
        let failed = 0;
        for (const row of rows) {
          try {
            const entry = rowToEntry(row);
            const target = memoryEntryFilePath(dir, entry.scope, entry.id);
            const rel = relative(dir, target);
            const existing = checkEntryPath(dir, target);
            // A previous attempt may already have published this file. Never
            // replace it, but make sure reindexing can recover the same id.
            const text = existing
              ? readFileSync(target, "utf8")
              : renderMemoryEntryMarkdown(entry, { idempotencyKey: row.idempotency_key ?? null });
            if (parseMemoryEntryMarkdown(text).entry.id !== row.id) {
              throw new MemoryValidationError("invalid_entry_file", `${rel} holds a different memory entry.`);
            }
            if (!existing) writeFileAtomic(target, text);
            this.db.query("UPDATE memory_entries SET file = ? WHERE id = ?").run(rel, row.id);
          } catch (error) {
            failed++;
            warnMemory(`could not promote ${row.id} (${row.scope}): ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        // This database is the only copy of any failed row. Abort the open
        // before refresh or an explicit rebuild can replace it with the files.
        if (failed) {
          throw new MemoryValidationError("invalid_entry_file", `Memory promotion failed for ${failed} row(s). Repair the reported entries and reopen the store.`);
        }
        this.setMeta("truth", "markdown");
      });
    }
    const legacy = join(dir, MEMORY_LEGACY_DB_FILENAME);
    if (autoMigrateLegacy && legacy !== this.path && lstatSync(legacy, { throwIfNoEntry: false })?.isFile()) {
      try {
        // An older Scout that is still running keeps writing to the legacy
        // ledger, so read it again whenever it changed since the last run.
        if (readLegacyMarker(dir)?.signature !== legacySignature(legacy)) {
          this.write(() => {
            const marker = readLegacyMarker(dir);
            if (marker?.signature === legacySignature(legacy)) return;
            const result = migrateLegacyMemorySqlite({
              legacyPath: legacy, memoryDir: dir, dryRun: false, now: this.now,
              ...(marker ? { updatedSince: marker.migratedAt - LEGACY_CLOCK_MARGIN_MS } : {}),
            });
            if (result.failed) warnMemory(`Legacy memory export failures: ${result.failed}. Will retry on next open.`);
          });
        }
      } catch (error) {
        // The legacy ledger stays where it is and the next open tries again.
        warnMemory(`could not read the older memories in ${legacy}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.refresh(true);
  }

  /**
   * Rebuild the cache when a file was added, edited or removed behind it. An
   * open store looks at most once a second.
   */
  private refresh(force = false): void {
    if (this.dir === null) return;
    const at = performance.now();
    if (!force && this.refreshedAt !== 0 && at - this.refreshedAt < REFRESH_INTERVAL_MS) return;
    const dir = this.dir;
    const stale = (): boolean => digestOf(dir, walkEntryFiles(dir)) !== (this.meta("files_digest") ?? "0");
    if (stale()) {
      this.write(() => {
        // Another writer may have been between its file and its commit.
        if (!stale()) return;
        for (const { file, reason } of this.rebuildIndexFromFiles().skipped) warnMemory(`skipped ${join(dir, file)}: ${reason}`);
      });
    }
    this.refreshedAt = performance.now();
  }

  /**
   * One entry as its file has it now. A change starts from this, not from the
   * cache, so it never writes old text over a hand edit.
   */
  private freshRow(id: string): EntryRow | null {
    const row = this.row(id);
    if (!row || this.dir === null || !row.file) return row;
    const file = join(this.dir, row.file);
    if (!checkEntryPath(this.dir, file)) return null;
    const { entry, idempotencyKey } = parseMemoryEntryMarkdown(readFileSync(file, "utf8"), row.created_at);
    if (entry.id !== id) throw new MemoryValidationError("invalid_entry_file", `${row.file} now holds the id ${entry.id}, not ${id}.`);
    return {
      ...row,
      writers: entry.writers ? JSON.stringify(entry.writers) : null,
      workspace_id: entry.workspaceId,
      owner_id: entry.ownerId,
      idempotency_key: idempotencyKey,
      scope: entry.scope,
      title: entry.title,
      body: entry.body,
      tags: JSON.stringify(entry.tags),
      facets: JSON.stringify(entry.facets),
      pinned: entry.pinned ? 1 : 0,
      trust: entry.trust,
      source_ref: entry.sourceRef,
      verified_at: entry.verifiedAt,
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
      ttl_at: entry.ttlAt,
      superseded_by: entry.supersededBy,
      forgotten_at: entry.forgottenAt,
    };
  }

  /**
   * Write an entry's Markdown file, the truth, before the cache row changes.
   * Returns the path inside the memory directory, or null for a store with
   * no files.
   */
  private writeEntryFile(
    entry: MemoryEntry,
    idempotencyKey: string | null,
    knownFile: string | null,
    onPublished?: (file: string) => void,
  ): string | null {
    if (this.dir === null) return null;
    const rel = knownFile ?? relative(this.dir, memoryEntryFilePath(this.dir, entry.scope, entry.id));
    const file = join(this.dir, rel);
    const stat = checkEntryPath(this.dir, file);
    let extra: Record<string, string> = {};
    let digest = BigInt(`0x${this.meta("files_digest") ?? "0"}`);
    if (stat) {
      // If the file was edited since it was indexed this token is not the one
      // in the digest, which leaves the digest stale and forces a rebuild.
      digest ^= fileToken(rel, stat);
      try {
        extra = parseMemoryEntryMarkdown(readFileSync(file, "utf8")).extra;
      } catch {
        extra = {};
      }
    }
    writeFileAtomic(file, renderMemoryEntryMarkdown(entry, { idempotencyKey, extra }));
    onPublished?.(file);
    this.setMeta("files_digest", (digest ^ fileToken(rel, statSync(file))).toString(16));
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
    return this.write(() => this.reindex(dir));
  }

  private reindex(dir: string): MemoryRebuildResult {
    const { files, parsed, skipped } = readEntryFiles(dir);
    this.db.exec("DELETE FROM memory_entries; DELETE FROM memory_entries_fts;");
    for (const { file, value } of parsed) this.insert(value.entry, value.idempotencyKey, file);
    this.setMeta("truth", "markdown");
    this.setMeta("files_digest", digestOf(dir, files));
    return { dir, indexed: parsed.length, skipped };
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const readVersion = (): number => (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    let version = readVersion();
    if (version > SCHEMA_VERSION) {
      throw new Error(`memory database ${this.path} has schema version ${version}; this Scout reads up to ${SCHEMA_VERSION}. Update Scout.`);
    }
    if (version === SCHEMA_VERSION) return;
    this.write(() => {
      // Another process may have created or upgraded the cache meanwhile.
      version = readVersion();
      if (version >= SCHEMA_VERSION) return;
      this.db.exec(META_SCHEMA);
      if (version === 0) {
        this.db.exec(SCHEMA);
      } else {
        const cols = new Set(
          (this.db.query("PRAGMA table_info(memory_entries)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (!cols.has("writers")) {
          this.db.exec("ALTER TABLE memory_entries ADD COLUMN writers TEXT");
        }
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
          "CREATE UNIQUE INDEX IF NOT EXISTS memory_entries_idempotency_idx ON memory_entries (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL",
        );
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  private ensurePageIndexes(): void {
    const current = (): boolean => {
      const names = new Set((this.db
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory_entries'")
        .all() as { name: string }[]).map((row) => row.name));
      return Object.keys(PAGE_INDEXES).every((name) => names.has(name)) && !SUPERSEDED_INDEXES.some((name) => names.has(name));
    };
    if (current()) return;
    this.write(() => {
      for (const [name, on] of Object.entries(PAGE_INDEXES)) this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
      for (const name of SUPERSEDED_INDEXES) this.db.exec(`DROP INDEX IF EXISTS ${name}`);
    });
  }

  private row(id: string): EntryRow | null {
    return this.db.query("SELECT * FROM memory_entries WHERE id = ?").get(id) as EntryRow | null;
  }

  /**
   * Only for an entry that insert() just added. Its id was free, so there is
   * no older search row to delete: entry_id is UNINDEXED, and a delete by it
   * reads the whole search index, once per file on a rebuild.
   */
  private indexFts(entry: MemoryEntry): void {
    // A forgotten entry keeps its row and its file but leaves the search index.
    if (entry.forgottenAt !== null) return;
    const searchableTags = [...entry.tags, ...entry.facets].join(" ");
    this.db
      .query("INSERT INTO memory_entries_fts (rowid, entry_id, title, body, tags, scope) VALUES (?, ?, ?, ?, ?, ?)")
      .run(ftsRowidForId(entry.id), entry.id, entry.title, entry.body, searchableTags, entry.scope);
  }

  private unindexFts(id: string): void {
    const rowid = ftsRowidForId(id);
    const keyed = this.db.query("SELECT 1 FROM memory_entries_fts WHERE rowid = ? AND entry_id = ?").get(rowid, id) !== null;
    if (keyed) this.db.query("DELETE FROM memory_entries_fts WHERE rowid = ?").run(rowid);
    // An older Scout let SQLite pick the rowid. A rebuild replaces those rows.
    else this.db.query("DELETE FROM memory_entries_fts WHERE entry_id = ?").run(id);
  }

  private insert(entry: MemoryEntry, idempotencyKey: string | null, file: string | null): void {
    this.db
      .query(`INSERT INTO memory_entries
        (id, workspace_id, owner_id, idempotency_key, file, scope, title, body, tags, facets, pinned, trust, source_ref, verified_at, created_at, updated_at, ttl_at, superseded_by, forgotten_at, writers)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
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
        entry.writers ? JSON.stringify(entry.writers) : null,
      );
    this.indexFts(entry);
  }

  // Presence alone freezes a scope. A partial or damaged marker never grants access.
  private freezeMarker(scope: MemoryScope): string {
    if (this.dir === null) throw new MemoryValidationError("no_memory_dir", "Memory policy requires a Markdown directory.");
    return join(this.dir, "agent-write-freezes", encodeURIComponent(scope));
  }

  policy(scope: string): { scope: MemoryScope; agentWrites: boolean } {
    const parsed = parseMemoryScope(scope);
    const marker = this.freezeMarker(parsed);
    return { scope: parsed, agentWrites: !checkMemoryPath(this.dir!, marker) };
  }

  setAgentWrites(scope: string, enabled: boolean) {
    if (this.writer.kind !== "operator") {
      throw new MemoryValidationError("operator_required", "Only a direct operator terminal can change memory policy.");
    }
    return this.write(() => {
      const current = this.policy(scope);
      if (current.agentWrites !== enabled) {
        const marker = this.freezeMarker(current.scope);
        if (enabled) unlinkSync(marker);
        else writeFileAtomic(marker, current.scope + "\n");
      }
      return { scope: current.scope, agentWrites: enabled };
    });
  }

  private checkWrite(scope: MemoryScope): void {
    if (this.dir !== null && this.writer.kind !== "operator" && !this.policy(scope).agentWrites) {
      throw new MemoryValidationError("agent_writes_frozen",
        `Agent writes frozen for ${scope}. Ask the operator to run scout memory policy --scope ${scope} --unfreeze.`);
    }
  }

  private ledger(now: number) {
    const dir = this.dir;
    if (dir === null) throw new MemoryValidationError("no_memory_dir", "History requires a Markdown directory.");
    return new MemoryLedger(dir, this.writer, now, file => Boolean(checkMemoryPath(dir, file)));
  }

  history(options: { scope?: string; entryId?: string; limit?: number } = {}): MemoryMutation[] {
    const scope = options.scope === undefined ? undefined : parseMemoryScope(options.scope);
    const limit = clampLimit(options.limit, 100, 20);
    return this.write(() => this.ledger(this.now()).history(item =>
      (!scope || item.scope === scope) && (options.entryId === undefined ||
        item.entryId === options.entryId || item.replacementId === options.entryId), limit));
  }

  redact(mutationId: string): MemoryMutation {
    if (this.writer.kind !== "operator") {
      throw new MemoryValidationError("operator_required", "Only a direct operator terminal can redact memory history.");
    }
    return this.write(() => this.ledger(this.now()).redact(mutationId));
  }

  private audited<T>(action: "put" | "supersede" | "forget", before: MemoryEntry | null, after: MemoryEntry,
    sensitive: boolean | undefined, change: (commit: () => void) => T, replacement?: MemoryEntry): T {
    if (this.dir === null) return change(() => {});
    return this.ledger(after.updatedAt).record(action, before, after, replacement, !!sensitive, undefined, change);
  }

  undo(mutationId: string, ifRevision?: string): MemoryEntry {
    this.refresh(true);
    return this.write(() => {
      const now = this.now();
      const ledger = this.ledger(now);
      const { target, snapshot } = ledger.load(mutationId);
      const checked = (id: string, revision: string) => {
        const row = this.freshRow(id);
        if (!row?.file) throw new MemoryValidationError("not_found", "Entry missing; review memory history.");
        const entry = rowToEntry(row);
        this.checkWrite(entry.scope);
        checkRevision(entry, revision);
        if (entry.ttlAt !== null && entry.ttlAt <= now) {
          throw new MemoryValidationError("expired", "Cannot undo an expired entry; put a new entry instead.");
        }
        return { row, entry };
      };
      const current = checked(target.entryId, target.afterRevision);
      checkRevision(current.entry, ifRevision);
      const replacement = target.replacementId ? checked(target.replacementId, target.replacementRevision!) : undefined;
      const hide = (entry: MemoryEntry): MemoryEntry => ({
        ...entry, writers: { ...entry.writers, forgotten: this.writer }, forgottenAt: now, updatedAt: now,
      });
      const restored = snapshot ? {
        ...current.entry, writers: snapshot.writers, updatedAt: snapshot.updatedAt,
        forgottenAt: snapshot.forgottenAt, supersededBy: snapshot.supersededBy,
      } : hide(current.entry);
      if (target.beforeRevision) checkRevision(restored, target.beforeRevision);
      restored.updatedAt = Math.max(now, current.entry.updatedAt + 1);
      const hidden = replacement && hide(replacement.entry);
      const rewrite = (entry: MemoryEntry, row: EntryRow, published: () => void) => {
        const file = this.writeEntryFile(entry, row.idempotency_key ?? null, row.file!, published);
        this.unindexFts(entry.id);
        this.db.query("DELETE FROM memory_entries WHERE id = ?").run(entry.id);
        this.insert(entry, row.idempotency_key ?? null, file);
      };
      return ledger.record("undo", current.entry, restored, hidden, false, target, commit => {
        let rollback = false;
        try {
          if (replacement && hidden) rewrite(hidden, replacement.row, () => { rollback = true; });
          rewrite(restored, current.row, () => { rollback = false; commit(); });
        } catch (error) {
          this.refreshedAt = 0;
          if (rollback && replacement) {
            this.writeEntryFile(replacement.entry, replacement.row.idempotency_key ?? null, replacement.row.file!);
          }
          throw error;
        }
        return restored;
      });
    });
  }

  put(input: MemoryPutInput): MemoryEntry {
    const scope = parseMemoryScope(input.scope);
    const workspaceId = validateIdToken("workspaceId", input.workspaceId, "default");
    const idempotencyKey = input.idempotencyKey?.trim() || null;
    const stored = (): MemoryEntry | null => {
      if (!idempotencyKey) return null;
      const existing = this.db
        .query("SELECT * FROM memory_entries WHERE workspace_id = ? AND idempotency_key = ? LIMIT 1")
        .get(workspaceId, idempotencyKey) as EntryRow | null;
      return existing ? rowToEntry(existing) : null;
    };
    const known = stored();
    if (known) {
      this.checkWrite(scope);
      return known;
    }
    const now = this.now();
    const entry: MemoryEntry = {
      id: newMemoryId(now),
      writers: { created: this.writer },
      workspaceId,
      ownerId: validateIdToken("ownerId", input.ownerId, "operator"),
      scope,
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
    return this.write(() => {
      this.checkWrite(scope);
      const other = stored();
      if (other) return other;
      return this.audited("put", null, entry, input.sensitive, commit => {
        this.insert(entry, idempotencyKey, this.writeEntryFile(entry, idempotencyKey, null, commit));
        return entry;
      });
    });
  }

  get(id: string): MemoryEntry | null {
    this.refresh();
    const row = this.freshRow(id);
    return row ? rowToEntry(row) : null;
  }

  private filters(options: MemoryListOptions, alias = "e", now?: number): { where: string[]; params: (string | number)[] } {
    const where = [`${alias}.forgotten_at IS NULL`];
    const params: (string | number)[] = [];
    if (options.workspaceId) {
      where.push(`${alias}.workspace_id = ?`);
      params.push(validateIdToken("workspaceId", options.workspaceId, "default"));
    }
    const scopes = [
      ...(options.scope !== undefined ? [options.scope] : []),
      ...(options.scopes ?? []),
    ].map(parseMemoryScope);
    if (scopes.length > 0) {
      where.push(`${alias}.scope IN (${scopes.map(() => "?").join(", ")})`);
      params.push(...scopes);
    }
    if (!options.includeSuperseded) where.push(`${alias}.superseded_by IS NULL`);
    if (!options.includeExpired) {
      where.push(`(${alias}.ttl_at IS NULL OR ${alias}.ttl_at > ?)`);
      params.push(now ?? this.now());
    }
    if (options.pinned) where.push(`${alias}.pinned = 1`);
    return { where, params };
  }

  list(options: MemoryListOptions = {}): MemoryEntry[] {
    this.refresh();
    const { where, params } = this.filters(options);
    const limit = clampLimit(options.limit, 500);
    return (this.db
      .query(
        `SELECT e.* FROM memory_entries e WHERE ${where.join(" AND ")}
         ORDER BY e.pinned DESC, e.updated_at DESC, e.id DESC LIMIT ?`,
      )
      .all(...params, limit) as EntryRow[]).map(rowToEntry);
  }

  /** One scope in radar rank order, without list()'s pin bias or 500-row cutoff.
   * Recheck the Markdown even for a fetch immediately following a header read. */
  *activeRadarEntries(scope: string, since: number, now: number, pointer?: string): Generator<MemoryEntry> {
    this.refresh(true);
    const { where, params } = this.filters({ scope }, "e", now);
    where.push("e.updated_at > ?");
    params.push(since);
    if (pointer !== undefined) {
      where.push("e.id = ?");
      params.push(pointer);
    }
    const rows = this.db.query(`SELECT e.* FROM memory_entries e WHERE ${where.join(" AND ")}
      ORDER BY ${RADAR_TRUST_RANK}, e.updated_at DESC, e.id ASC`).iterate(...params);
    for (const row of rows) {
      // A same-size edit within one mtime tick can leave the index digest
      // unchanged. For phase 2 re-read just the scoped file and recheck it.
      const fresh = pointer === undefined ? row as EntryRow : this.freshRow(pointer);
      if (fresh && fresh.scope === scope && fresh.forgotten_at === null && fresh.superseded_by === null
        && (fresh.ttl_at === null || fresh.ttl_at > now)) yield rowToEntry(fresh);
    }
  }

  /** Complete enumeration of active entries in a workspace without silent 500-row clipping. */
  listAllActive(options: { workspaceId?: string } = {}): MemoryEntry[] {
    this.refresh();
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
    this.refresh();
    const roleScope = options.roleSlug ? `role:${options.roleSlug.trim().toLowerCase()}` : null;
    const limit = clampLimit(options.limit, 500);
    const matched: MemoryEntry[] = [];
    const pageSize = 500;
    let after: EntryRow | undefined;
    while (matched.length < limit) {
      const page = after ? [...where, "(e.pinned, e.updated_at, e.id) < (?, ?, ?)"] : where;
      const rows = this.db
        .query(
          `SELECT e.* FROM memory_entries e WHERE ${page.join(" AND ")}
           ORDER BY e.pinned DESC, e.updated_at DESC, e.id DESC LIMIT ?`,
        )
        .all(...params, ...(after ? [after.pinned, after.updated_at, after.id] : []), pageSize) as EntryRow[];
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
      after = rows[rows.length - 1];
    }
    return matched;
  }

  search(query: string, options: MemorySearchOptions = {}): MemorySearchHit[] {
    const match = memoryFtsQuery(query);
    if (!match) throw new MemoryValidationError("empty_query", "memory search needs at least one word.");
    const { where, params } = this.filters(options);
    const limit = clampLimit(options.limit, 100, 20);
    this.refresh();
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
    this.refresh(true);
    return this.write(() => {
      const oldRow = this.freshRow(oldId);
      if (!oldRow) throw new MemoryValidationError("not_found", `no memory entry ${oldId}.`);
      const old = rowToEntry(oldRow);
      this.checkWrite(old.scope);
      checkRevision(old, input.ifRevision);
      if (old.forgottenAt !== null) throw new MemoryValidationError("forgotten", `memory entry ${oldId} was forgotten; put a new entry instead.`);
      if (old.supersededBy !== null) {
        throw new MemoryValidationError("already_superseded", `memory entry ${oldId} is already superseded by ${old.supersededBy}; supersede that one.`);
      }
      const now = this.now();
      const entry: MemoryEntry = {
        id: newMemoryId(now),
        writers: { created: this.writer },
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
      const superseded: MemoryEntry = { ...old, writers: { ...old.writers, superseded: this.writer }, supersededBy: entry.id, updatedAt: now };
      return this.audited("supersede", old, superseded, input.sensitive, commit => {
        // SQLite rolls back its own writes, not a published replacement. Undo
        // only until the old file points at it, even if cache bookkeeping fails.
        let pending: string | null = null;
        try {
          const replacement = this.writeEntryFile(entry, null, null, (path) => { pending = path; });
          this.insert(entry, null, replacement);
          const file = this.writeEntryFile(superseded, oldRow.idempotency_key ?? null, oldRow.file ?? null, () => { pending = null; commit(); });
          this.db.query("UPDATE memory_entries SET superseded_by = ?, updated_at = ?, file = ?, writers = ? WHERE id = ?")
            .run(entry.id, now, file, JSON.stringify(superseded.writers), oldId);
        } catch (error) {
          if (pending === null) {
            // Both files may have changed while SQLite is rolling back.
            this.refreshedAt = 0;
          } else {
            try {
              if (checkEntryPath(this.dir!, pending)) unlinkSync(pending);
            } catch (cleanup) {
              throw new AggregateError([error, cleanup], `Could not roll back replacement ${entry.id} for ${oldId}; check both entries.`);
            }
          }
          throw error;
        }
        return { superseded, entry };
      }, entry);
    });
  }

  forget(id: string, ifRevision?: string, sensitive = false): MemoryEntry {
    this.refresh(true);
    return this.write(() => {
      const row = this.freshRow(id);
      if (!row) throw new MemoryValidationError("not_found", `no memory entry ${id}.`);
      const entry = rowToEntry(row);
      this.checkWrite(entry.scope);
      checkRevision(entry, ifRevision);
      if (entry.forgottenAt !== null) return entry;
      const now = this.now();
      const forgotten: MemoryEntry = { ...entry, writers: { ...entry.writers, forgotten: this.writer }, forgottenAt: now, updatedAt: now };
      return this.audited("forget", entry, forgotten, sensitive, commit => {
        const file = this.writeEntryFile(forgotten, row.idempotency_key ?? null, row.file ?? null, commit);
        this.db.query("UPDATE memory_entries SET forgotten_at = ?, updated_at = ?, file = ?, writers = ? WHERE id = ?")
          .run(now, now, file, JSON.stringify(forgotten.writers), id);
        this.unindexFts(id);
        return forgotten;
      });
    });
  }

  /** Every scope that has ever held an entry, so a mirror can be emptied. */
  scopes(): MemoryScope[] {
    this.refresh();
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
      lines.push(`## ${titleLine(entry)}${entry.pinned ? " (pinned)" : ""}`, "");
      const meta = [
        `id \`${entry.id}\``,
        `trust ${entry.trust}`,
        `verified ${isoOrNull(entry.verifiedAt)}`,
        ...(entry.sourceRef ? [`source ${entry.sourceRef}`] : []),
        ...(entry.tags.length ? [`tags ${entry.tags.join(", ")}`] : []),
        ...(entry.ttlAt !== null ? [`expires ${isoOrNull(entry.ttlAt)}`] : []),
      ];
      lines.push(meta.join(" · "), "", entry.body.trimEnd(), "");
    }
    return lines.join("\n");
  }

  syncMarkdownMirror(dir: string = this.dir ?? dirname(this.path)): MemorySyncResult {
    const files: string[] = [];
    for (const scope of this.scopes()) {
      const file = memoryMirrorPath(dir, scope);
      checkMemoryPath(dir, file);
      writeFileAtomic(file, this.renderScopeMarkdown(scope));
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

/** A title with line breaks could pose as a heading or another entry in rendered text. */
function titleLine(entry: MemoryEntry): string {
  return entry.title.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

function renderHotLine(entry: MemoryEntry): string {
  const body = entry.body.replace(/\s+/g, " ").trim();
  const clipped = body.length > HOT_ENTRY_BODY_CHARS ? `${body.slice(0, HOT_ENTRY_BODY_CHARS - 1)}…` : body;
  return `- ${entry.pinned ? "[pinned] " : ""}**${titleLine(entry)}**: ${clipped} (${entry.id})\n`;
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

/** An entry is stamped just before it is committed, so look back a little further than the last run. */
const LEGACY_CLOCK_MARGIN_MS = 60_000;

type LegacyMarker = { migratedAt: number; signature: string | null };

function readLegacyMarker(dir: string): LegacyMarker | null {
  let text: string;
  try {
    const file = join(dir, MEMORY_LEGACY_MIGRATION_MARKER);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text) as { migratedAt?: unknown; signature?: unknown };
    const migratedAt = Date.parse(String(value.migratedAt));
    if (Number.isFinite(migratedAt)) return { migratedAt, signature: typeof value.signature === "string" ? value.signature : null };
  } catch {
    // fall through: a damaged marker counts as no marker, and files that exist are kept
  }
  return null;
}

/** Changes whenever the legacy ledger is written, in WAL mode too. */
function legacySignature(path: string): string {
  return [path, `${path}-wal`].map((file) => {
    try {
      const stat = statSync(file);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return "none";
    }
  }).join("/");
}

function selectLegacyRows(path: string, readonly: boolean): EntryRow[] {
  const db = readonly ? new Database(path, { readonly: true }) : new Database(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const hasTable = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'").get() !== null;
    return hasTable ? db.query("SELECT * FROM memory_entries ORDER BY created_at ASC, id ASC").all() as EntryRow[] : [];
  } finally {
    db.close();
  }
}

/**
 * SQLite cannot open a WAL database read-only when its -shm file is gone, as
 * in a restored copy. Then read a private copy, so the original stays
 * untouched.
 */
function readLegacyRows(path: string): EntryRow[] {
  try {
    return selectLegacyRows(path, true);
  } catch {
    const scratch = mkdtempSync(join(tmpdir(), "scout-memory-legacy-"));
    try {
      const copy = join(scratch, basename(path));
      copyFileSync(path, copy);
      if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
      return selectLegacyRows(copy, false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

export type LegacyMemoryMigrationOptions = {
  /** Preview only: read the legacy rows and report, write nothing. Default true. */
  dryRun?: boolean;
  /** Defaults to memory.sqlite inside the memory directory. */
  legacyPath?: string;
  memoryDir?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /**
   * For a repeat run: take only rows changed at or after this time, so a file
   * the operator deleted stays deleted. A row that was forgotten or
   * superseded since then passes that on to its file.
   */
  updatedSince?: number;
};

export type LegacyMemoryMigrationItem = {
  id: string;
  scope: string;
  title: string;
  /** Path inside the memory directory, or null when the row has no safe path. */
  file: string | null;
  action: "write" | "skip" | "fail";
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
  failed: number;
  items: LegacyMemoryMigrationItem[];
  /** The marker written on apply, or null. */
  markerPath: string | null;
};

/** The legacy API never edits text: it only forgets or supersedes. Keep the file's own text. */
function carryLegacyRemoval(file: string, row: MemoryEntry): boolean {
  if (row.forgottenAt === null && row.supersededBy === null) return false;
  const current = parseMemoryEntryMarkdown(readFileSync(file, "utf8"));
  const { entry } = current;
  const forgottenAt = entry.forgottenAt ?? row.forgottenAt;
  const supersededBy = entry.supersededBy ?? row.supersededBy;
  if (forgottenAt === entry.forgottenAt && supersededBy === entry.supersededBy) return false;
  writeFileAtomic(file, renderMemoryEntryMarkdown(
    { ...entry, forgottenAt, supersededBy, updatedAt: Math.max(entry.updatedAt, row.updatedAt) },
    { idempotencyKey: current.idempotencyKey, extra: current.extra },
  ));
  return true;
}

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
    dryRun, legacyPath, memoryDir, found: false, total: 0, written: 0, skipped: 0, failed: 0, items: [], markerPath: null,
  };
  checkMemoryDir(memoryDir);
  if (!lstatSync(legacyPath, { throwIfNoEntry: false })?.isFile()) return result;
  result.found = true;

  const startedAt = (options.now ?? Date.now)();
  const signature = legacySignature(legacyPath);
  const since = options.updatedSince;
  const rows = readLegacyRows(legacyPath).filter((row) => since === undefined || row.updated_at >= since);

  result.total = rows.length;
  for (const row of rows) {
    const item: LegacyMemoryMigrationItem = { id: row.id, scope: row.scope, title: row.title, file: null, action: "skip" };
    result.items.push(item);
    try {
      const entry = rowToEntry(row);
      const file = memoryEntryFilePath(memoryDir, entry.scope, entry.id);
      item.file = relative(memoryDir, file);
      if (checkEntryPath(memoryDir, file)) {
        if (since === undefined || dryRun || !carryLegacyRemoval(file, entry)) {
          item.reason = "file already exists";
          result.skipped += 1;
          continue;
        }
      } else {
        const text = renderMemoryEntryMarkdown(entry, {
          idempotencyKey: row.idempotency_key ?? null,
          extra: { migratedFrom: "legacy-sqlite" },
        });
        // A successful export must also survive reindexing.
        parseMemoryEntryMarkdown(text);
        if (!dryRun) writeFileAtomic(file, text);
      }
      item.action = "write";
      result.written += 1;
    } catch (error) {
      item.action = "fail";
      item.reason = error instanceof Error ? error.message : String(error);
      result.failed += 1;
    }
  }

  // Keep the last successful watermark so the next open retries failed rows.
  if (!dryRun && result.failed === 0) {
    const markerPath = join(memoryDir, MEMORY_LEGACY_MIGRATION_MARKER);
    checkMemoryPath(memoryDir, markerPath);
    writeFileAtomic(markerPath, `${JSON.stringify({
      migratedAt: new Date(startedAt).toISOString(),
      source: basename(legacyPath),
      signature,
      total: result.total,
      written: result.written,
      skipped: result.skipped,
      note: "The legacy database was read, not changed. It stays as the backup; the Markdown files are now the truth.",
    }, null, 2)}\n`);
    result.markerPath = markerPath;
  }
  return result;
}

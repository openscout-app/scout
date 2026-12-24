/**
 * `scout.clue/v1`: a short plain file an agent or the operator leaves for the
 * next reader. It names who wrote it, the Git revision it was true at, the
 * paths it is about and when it expires.
 *
 * A clue is a Markdown file with a small front matter block:
 *
 *   ---
 *   schema: scout.clue/v1
 *   scope: project
 *   project: github.com/owner/repo
 *   revision: <full Git object id>
 *   paths: [src/route.ts]
 *   author: { harness: claude, agent: lead }
 *   written: 2026-12-23T21:10:00-05:00
 *   ---
 *   **Cut:** ...
 *
 * This module is pure. It parses and validates the file and decides, from
 * facts the caller observed, whether the clue is still safe to offer. It
 * never reads the file system or runs Git.
 */

import { CHECKPOINT_OBJECT_FORMATS, isFullGitOid, type CheckpointObjectFormat } from "./checkpoint.js";

export const CLUE_SCHEMA = "scout.clue/v1" as const;

export const CLUE_TRUST_LEVELS = ["operator", "receipt", "agent"] as const;
export type ClueTrust = (typeof CLUE_TRUST_LEVELS)[number];

export const CLUE_VERDICTS = ["fresh", "moved", "expired", "orphaned", "unverifiable"] as const;
export type ClueVerdictKind = (typeof CLUE_VERDICTS)[number];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const CLUE_LIMITS = {
  /** A clue that needs more than this is a note with a link. */
  bodyBytes: 2 * 1024,
  /** Whole file, front matter included. */
  fileBytes: 16 * 1024,
  maxPaths: 32,
  pathCharacters: 512,
  maxSources: 16,
  sourceCharacters: 256,
  projectCharacters: 512,
  branchCharacters: 256,
  idCharacters: 256,
  taskExpiryMs: 72 * HOUR_MS,
  projectExpiryMs: 7 * DAY_MS,
  maxExpiryMs: 30 * DAY_MS,
  /** How far ahead of the reader's clock `written` may be. */
  clockSkewMs: 5 * 60 * 1000,
} as const;

export type ClueScope =
  | { kind: "project" }
  | { kind: "task"; id: string }
  | { kind: "role"; slug: string };

export interface ClueAuthor {
  harness: string;
  agent: string | null;
  session: string | null;
}

export interface ScoutClue {
  schema: typeof CLUE_SCHEMA;
  scope: ClueScope;
  /** Sanitized Git remote (`host/owner/repo`), never a local path. */
  project: string;
  /** Branch the clue was written on, or null when it applies to any branch. */
  branch: string | null;
  objectFormat: CheckpointObjectFormat;
  /** Full Git commit object id the clue was true at. */
  revision: string;
  /** Repository-relative POSIX paths (files or directories) the clue is about. */
  paths: string[];
  author: ClueAuthor;
  trust: ClueTrust;
  /** Evidence references such as `task:<id>` or `commit:<id>`. */
  source: string[];
  /** Epoch milliseconds. */
  writtenAt: number;
  /** Epoch milliseconds. Defaulted from the scope when the file names none. */
  expiresAt: number;
  body: string;
}

export type ClueValidationResult =
  | { ok: true; clue: ScoutClue }
  | { ok: false; errors: string[] };

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9.-]*\/[A-Za-z0-9._~/-]+$/;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ROLE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const PLAIN_SCALAR_PATTERN = /^[A-Za-z0-9._/+-][A-Za-z0-9._/:+-]*$/;
const TRUST_SET = new Set<string>(CLUE_TRUST_LEVELS);

const ALLOWED_KEYS = new Set([
  "schema",
  "scope",
  "project",
  "branch",
  "revision",
  "paths",
  "author",
  "trust",
  "source",
  "written",
  "expires",
  "body",
]);
const ALLOWED_AUTHOR_KEYS = new Set(["harness", "agent", "session"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** `project`, `task:<id>` or `role:<slug>`; null for anything else. */
export function parseClueScope(raw: string): ClueScope | null {
  const value = raw.trim();
  if (value === "project") return { kind: "project" };
  if (value.startsWith("task:")) {
    const id = value.slice("task:".length);
    if (id.length > CLUE_LIMITS.idCharacters || !TASK_ID_PATTERN.test(id)) return null;
    return { kind: "task", id };
  }
  if (value.startsWith("role:")) {
    const slug = value.slice("role:".length);
    return ROLE_SLUG_PATTERN.test(slug) ? { kind: "role", slug } : null;
  }
  return null;
}

export function formatClueScope(scope: ClueScope): string {
  if (scope.kind === "task") return `task:${scope.id}`;
  if (scope.kind === "role") return `role:${scope.slug}`;
  return "project";
}

/** 72 hours for a task clue, 7 days for a project or role clue. */
export function defaultClueExpiryMs(scope: ClueScope): number {
  return scope.kind === "task" ? CLUE_LIMITS.taskExpiryMs : CLUE_LIMITS.projectExpiryMs;
}

/**
 * Normalizes a repository-relative POSIX path. Returns null for absolute
 * paths, home paths, Windows paths, parent traversal or control characters.
 */
export function normalizeCluePath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value || value.length > CLUE_LIMITS.pathCharacters) return null;
  if (CONTROL_CHAR_PATTERN.test(value) || value.includes("\\")) return null;
  if (value.startsWith("/") || value.startsWith("~") || WINDOWS_DRIVE_PATTERN.test(value)) return null;
  while (value.startsWith("./")) value = value.slice(2);
  value = value.replace(/\/+$/, "");
  if (!value || value === ".") return null;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return value;
}

function parseClueTimestamp(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!TIMESTAMP_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL_CHAR_PATTERN.test(value);
}

/**
 * Validates the fields of a clue: the front matter keys as written in the
 * file, plus `body`. Timestamps are ISO 8601 strings with a time zone.
 */
export function validateClue(input: unknown): ClueValidationResult {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["clue must be an object"] };
  }
  const errors: string[] = [];

  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`unexpected field: ${key}`);
  }

  if (input.schema !== CLUE_SCHEMA) errors.push(`schema must be ${CLUE_SCHEMA}`);

  let scope: ClueScope = { kind: "project" };
  const parsedScope = typeof input.scope === "string" ? parseClueScope(input.scope) : null;
  if (!parsedScope) errors.push("scope must be project, task:<id> or role:<slug>");
  else scope = parsedScope;

  let project = "";
  if (
    typeof input.project !== "string" ||
    input.project.length > CLUE_LIMITS.projectCharacters ||
    !PROJECT_PATTERN.test(input.project) ||
    input.project.includes("..") ||
    input.project.endsWith("/")
  ) {
    errors.push("project must be a sanitized Git remote (host/owner/repo), not a path or URL");
  } else {
    project = input.project;
  }

  let branch: string | null = null;
  if (input.branch !== undefined && input.branch !== null) {
    if (!validText(input.branch, CLUE_LIMITS.branchCharacters) || /\s/.test(input.branch)) {
      errors.push("branch must be a branch name");
    } else {
      branch = input.branch;
    }
  }

  let objectFormat: CheckpointObjectFormat = "sha1";
  let revision = "";
  const matchedFormat = typeof input.revision === "string"
    ? CHECKPOINT_OBJECT_FORMATS.find((format) => isFullGitOid(input.revision as string, format))
    : undefined;
  if (!matchedFormat) {
    errors.push("revision must be a full Git object id (40 or 64 lowercase hex characters)");
  } else {
    objectFormat = matchedFormat;
    revision = input.revision as string;
  }

  const paths: string[] = [];
  if (input.paths !== undefined && input.paths !== null) {
    if (!Array.isArray(input.paths)) {
      errors.push("paths must be a list");
    } else {
      if (input.paths.length > CLUE_LIMITS.maxPaths) errors.push(`paths exceeds max (${CLUE_LIMITS.maxPaths})`);
      input.paths.forEach((entry, index) => {
        const normalized = typeof entry === "string" ? normalizeCluePath(entry) : null;
        if (!normalized) errors.push(`paths[${index}] must be a repository-relative POSIX path`);
        else if (!paths.includes(normalized)) paths.push(normalized);
      });
    }
  }

  const author: ClueAuthor = { harness: "", agent: null, session: null };
  if (!isPlainObject(input.author)) {
    errors.push("author must be a mapping with a harness");
  } else {
    for (const key of Object.keys(input.author)) {
      if (!ALLOWED_AUTHOR_KEYS.has(key)) errors.push(`unexpected author field: ${key}`);
    }
    if (!validText(input.author.harness, CLUE_LIMITS.idCharacters)) errors.push("author.harness must be a non-empty string");
    else author.harness = input.author.harness.trim();
    for (const key of ["agent", "session"] as const) {
      const value = input.author[key];
      if (value === undefined || value === null) continue;
      if (!validText(value, CLUE_LIMITS.idCharacters)) errors.push(`author.${key} must be a non-empty string when present`);
      else author[key] = value.trim();
    }
  }

  let trust: ClueTrust = "agent";
  if (input.trust !== undefined && input.trust !== null) {
    if (typeof input.trust !== "string" || !TRUST_SET.has(input.trust)) {
      errors.push(`trust must be one of ${CLUE_TRUST_LEVELS.join(", ")}`);
    } else {
      trust = input.trust as ClueTrust;
    }
  }

  const source: string[] = [];
  if (input.source !== undefined && input.source !== null) {
    if (!Array.isArray(input.source)) {
      errors.push("source must be a list");
    } else {
      if (input.source.length > CLUE_LIMITS.maxSources) errors.push(`source exceeds max (${CLUE_LIMITS.maxSources})`);
      input.source.forEach((entry, index) => {
        if (!validText(entry, CLUE_LIMITS.sourceCharacters)) errors.push(`source[${index}] must be a non-empty reference`);
        else source.push(entry.trim());
      });
    }
  }

  let writtenAt = 0;
  const written = parseClueTimestamp(input.written);
  if (written === null) errors.push("written must be an ISO 8601 timestamp with a time zone");
  else writtenAt = written;

  let expiresAt = writtenAt + defaultClueExpiryMs(scope);
  if (input.expires !== undefined && input.expires !== null) {
    const expires = parseClueTimestamp(input.expires);
    if (expires === null) {
      errors.push("expires must be an ISO 8601 timestamp with a time zone");
    } else if (written !== null) {
      if (expires <= written) errors.push("expires must be after written");
      else if (expires - written > CLUE_LIMITS.maxExpiryMs) errors.push("expires must be at most 30 days after written");
      else expiresAt = expires;
    }
  }

  let body = "";
  if (typeof input.body !== "string" || !input.body.trim()) {
    errors.push("body must not be empty");
  } else {
    body = input.body.trim();
    if (utf8ByteLength(body) > CLUE_LIMITS.bodyBytes) {
      errors.push(`body exceeds ${CLUE_LIMITS.bodyBytes} bytes; write a note and link it`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    clue: { schema: CLUE_SCHEMA, scope, project, branch, objectFormat, revision, paths, author, trust, source, writtenAt, expiresAt, body },
  };
}

// ---------------------------------------------------------------------------
// Front matter. A deliberately small subset of YAML: `key: value` lines,
// quoted strings, flow lists (`[a, b]`), flow mappings (`{ k: v }`), block
// lists (`- item`) and `#` comments. Every scalar stays a string.
// ---------------------------------------------------------------------------

type FrontMatterValue = string | string[] | Record<string, string>;

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (quote) {
      if (char === "\\" && quote === '"') i += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw: string, errors: string[], where: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* fall through */
    }
    errors.push(`${where}: malformed double-quoted string`);
    return "";
  }
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) {
      errors.push(`${where}: malformed single-quoted string`);
      return "";
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/** Splits `a, "b, c", d` on top-level commas. */
function splitFlow(inner: string): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i]!;
    if (quote) {
      current += char;
      if (char === "\\" && quote === '"' && i + 1 < inner.length) {
        current += inner[i + 1]!;
        i += 1;
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ",") {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim() || parts.length > 0) parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

function parseFrontMatterValue(raw: string, errors: string[], where: string): FrontMatterValue {
  const value = raw.trim();
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) {
      errors.push(`${where}: list is missing its closing bracket`);
      return [];
    }
    return splitFlow(value.slice(1, -1)).map((item) => parseScalar(item, errors, where));
  }
  if (value.startsWith("{")) {
    if (!value.endsWith("}")) {
      errors.push(`${where}: mapping is missing its closing brace`);
      return {};
    }
    const mapping: Record<string, string> = {};
    for (const pair of splitFlow(value.slice(1, -1))) {
      const colon = pair.indexOf(":");
      if (colon <= 0) {
        errors.push(`${where}: mapping entries must be key: value`);
        continue;
      }
      mapping[pair.slice(0, colon).trim()] = parseScalar(pair.slice(colon + 1), errors, where);
    }
    return mapping;
  }
  return parseScalar(value, errors, where);
}

/** Parses the text of a clue file and validates it. */
export function parseClue(text: string): ClueValidationResult {
  if (typeof text !== "string") return { ok: false, errors: ["clue must be text"] };
  if (utf8ByteLength(text) > CLUE_LIMITS.fileBytes) {
    return { ok: false, errors: [`clue file exceeds ${CLUE_LIMITS.fileBytes} bytes`] };
  }
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return { ok: false, errors: ["clue must start with a --- front matter block"] };
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) {
    return { ok: false, errors: ["front matter block is not closed with ---"] };
  }

  const errors: string[] = [];
  const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let openList: string[] | null = null;
  for (let i = 1; i < end; i += 1) {
    const line = stripComment(lines[i]!).replace(/\s+$/, "");
    if (!line.trim()) continue;
    const where = `front matter line ${i + 1}`;
    const item = /^\s*-\s+(.*)$/.exec(line) ?? (/^\s*-$/.test(line) ? ["", ""] : null);
    if (item) {
      if (!openList) errors.push(`${where}: list item without a key`);
      else if (item[1]!.trim()) openList.push(parseScalar(item[1]!, errors, where));
      continue;
    }
    openList = null;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!match) {
      errors.push(`${where}: expected key: value`);
      continue;
    }
    const key = match[1]!;
    if (key in fields) {
      errors.push(`${where}: duplicate key ${key}`);
      continue;
    }
    const rest = match[2]?.trim() ?? "";
    if (!rest) {
      openList = [];
      fields[key] = openList;
    } else {
      fields[key] = parseFrontMatterValue(rest, errors, where);
    }
  }
  if ("body" in fields) errors.push("body belongs below the front matter, not in it");
  if (errors.length > 0) return { ok: false, errors };

  return validateClue({ ...fields, body: lines.slice(end + 1).join("\n") });
}

function serializeScalar(value: string): string {
  return PLAIN_SCALAR_PATTERN.test(value) ? value : JSON.stringify(value);
}

/** Canonical file text for a clue. `parseClue` reads it back unchanged. */
export function serializeClue(clue: ScoutClue): string {
  const author = [
    `harness: ${JSON.stringify(clue.author.harness)}`,
    ...(clue.author.agent ? [`agent: ${JSON.stringify(clue.author.agent)}`] : []),
    ...(clue.author.session ? [`session: ${JSON.stringify(clue.author.session)}`] : []),
  ];
  const list = (values: readonly string[]) => `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
  return [
    "---",
    `schema: ${CLUE_SCHEMA}`,
    `scope: ${serializeScalar(formatClueScope(clue.scope))}`,
    `project: ${serializeScalar(clue.project)}`,
    ...(clue.branch ? [`branch: ${serializeScalar(clue.branch)}`] : []),
    `revision: ${clue.revision}`,
    `paths: ${list(clue.paths)}`,
    `author: { ${author.join(", ")} }`,
    `trust: ${clue.trust}`,
    `source: ${list(clue.source)}`,
    `written: ${new Date(clue.writtenAt).toISOString()}`,
    `expires: ${new Date(clue.expiresAt).toISOString()}`,
    "---",
    clue.body.trim(),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

export const CLUE_VERDICT_REASONS = [
  "current",
  "past_expiry",
  "paths_changed",
  "branch_gone",
  "branch_merged",
  "repository_unavailable",
  "revision_not_in_history",
  "drift_not_checked",
  "written_in_future",
] as const;
export type ClueVerdictReason = (typeof CLUE_VERDICT_REASONS)[number];

/** Facts the caller observed about the clue's repository on this host. */
export interface ClueVerdictInput {
  /** Epoch milliseconds. */
  now: number;
  /** Current head of the clue's repository here. Omit when the repository is not on this host. */
  currentRev?: string | null;
  /** Repository-relative paths that differ between `clue.revision` and `currentRev`. */
  changedFiles?: readonly string[];
  /** Whether `clue.revision` is an ancestor of `currentRev`. Omit when not checked. */
  revisionIsAncestor?: boolean;
  /** State of `clue.branch` here. Omit when not checked or the clue names no branch. */
  branch?: "present" | "gone" | "merged";
}

export interface ClueVerdict {
  verdict: ClueVerdictKind;
  reason: ClueVerdictReason;
  /** True when the clue may be offered as context: `fresh` only. */
  offered: boolean;
  /** True for `moved`, `expired` and `orphaned`: listed, never offered. */
  stale: boolean;
  /** The named paths that changed, for `moved`. */
  changedPaths: string[];
  detail: string;
}

function verdict(kind: ClueVerdictKind, reason: ClueVerdictReason, detail: string, changedPaths: string[] = []): ClueVerdict {
  return {
    verdict: kind,
    reason,
    offered: kind === "fresh",
    stale: kind === "moved" || kind === "expired" || kind === "orphaned",
    changedPaths,
    detail,
  };
}

/**
 * Normalizes a repository-relative Git path observed from `git diff -z`.
 * Unlike `normalizeCluePath` for authored clue targets, real Git trees can hold
 * deeply nested (>260 char) or newline-bearing filenames; discarding them would
 * falsely report an unchanged clue as fresh.
 */
function normalizeObservedGitPath(raw: string): string | null {
  if (typeof raw !== "string" || !raw || raw.includes("\0") || raw.includes("\\")) return null;
  if (raw.startsWith("/") || raw.startsWith("~") || WINDOWS_DRIVE_PATTERN.test(raw)) return null;
  let value = raw;
  while (value.startsWith("./")) value = value.slice(2);
  value = value.replace(/\/+$/, "");
  if (!value || value === ".") return null;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return value;
}

/** Changed files at or under one of the clue's named paths. */
export function clueChangedPaths(clue: Pick<ScoutClue, "paths">, changedFiles: readonly string[]): string[] {
  const hits = new Set<string>();
  for (const raw of changedFiles) {
    const file = normalizeObservedGitPath(raw);
    if (!file) continue;
    if (clue.paths.some((path) => file === path || file.startsWith(`${path}/`))) hits.add(file);
  }
  return [...hits].sort();
}

/**
 * Decides whether a clue is still safe to offer. Pure: the same clue and the
 * same observations always give the same verdict.
 *
 * Order: a clue dated in the future is refused first, because its expiry is
 * counted from that date and would otherwise outlive the 30-day cap. Expiry
 * needs no repository, so it comes next. A clue whose
 * repository is not here is `unverifiable`. Then the branch, then drift on the
 * named paths. A clue that names no paths cannot drift; it lives until it
 * expires or its revision leaves the history.
 */
export function clueVerdict(clue: ScoutClue, input: ClueVerdictInput): ClueVerdict {
  if (clue.writtenAt > input.now + CLUE_LIMITS.clockSkewMs) {
    return verdict("unverifiable", "written_in_future", `written ${new Date(clue.writtenAt).toISOString()}, which is in the future`);
  }
  if (input.now >= clue.expiresAt) {
    return verdict("expired", "past_expiry", `expired ${new Date(clue.expiresAt).toISOString()}`);
  }
  if (!input.currentRev) {
    return verdict("unverifiable", "repository_unavailable", `the repository for ${clue.project} was not checked on this host`);
  }
  if (clue.branch && input.branch === "gone") {
    return verdict("orphaned", "branch_gone", `branch ${clue.branch} is gone`);
  }
  if (clue.branch && input.branch === "merged") {
    return verdict("orphaned", "branch_merged", `branch ${clue.branch} was merged`);
  }
  if (input.currentRev === clue.revision) {
    return verdict("fresh", "current", "the repository is at the clue's revision");
  }
  const changedPaths = input.changedFiles ? clueChangedPaths(clue, input.changedFiles) : [];
  if (changedPaths.length > 0) {
    return verdict("moved", "paths_changed", `${changedPaths.length} named path(s) changed since the clue's revision`, changedPaths);
  }
  if (clue.paths.length > 0 && input.changedFiles?.some((raw) => normalizeObservedGitPath(raw) === null)) {
    return verdict("unverifiable", "drift_not_checked", "observed changed files included an uncheckable path");
  }
  if (input.revisionIsAncestor === false) {
    return verdict("unverifiable", "revision_not_in_history", "the clue's revision is not an ancestor of the current head");
  }
  if (clue.paths.length > 0 && input.changedFiles === undefined) {
    return verdict("unverifiable", "drift_not_checked", "changes to the named paths were not checked");
  }
  if (input.revisionIsAncestor === undefined) {
    return verdict("unverifiable", "drift_not_checked", "the clue's revision was not checked against the current head");
  }
  return verdict("fresh", "current", clue.paths.length > 0 ? "the named paths are unchanged since the clue's revision" : "the clue's revision is in the current history");
}

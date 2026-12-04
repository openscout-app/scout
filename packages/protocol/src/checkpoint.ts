/**
 * Revision-bound checkpoints (`scout.checkpoint/v1`).
 *
 * One small, immutable, publish-safe JSON document answering:
 * "Can I build against this revision, what was checked, and what evidence exists?"
 *
 * Rules:
 * - Full Git OIDs plus objectFormat (`sha1` or `sha256`); never abbreviated hashes.
 * - Never carry absolute filesystem paths, host names, Hub sequence numbers,
 *   byte offsets, raw transcripts, tool stdout, or approval/milestone verdicts.
 * - A check binds to `subject.head` only when the worktree was clean before and
 *   after the run; otherwise `revision` is `null` and `check_unbound` is recorded.
 */

export const CHECKPOINT_SCHEMA = "scout.checkpoint/v1" as const;

export const CHECKPOINT_OBJECT_FORMATS = ["sha1", "sha256"] as const;
export type CheckpointObjectFormat = (typeof CHECKPOINT_OBJECT_FORMATS)[number];

export const CHECKPOINT_MISSING_FLAGS = [
  "base_unknown",
  "no_checks",
  "worktree_dirty",
  "check_unbound",
] as const;
export type CheckpointMissingFlag = (typeof CHECKPOINT_MISSING_FLAGS)[number];

export const CHECKPOINT_CHECK_EVIDENCE = ["observed"] as const;
export type CheckpointCheckEvidence = (typeof CHECKPOINT_CHECK_EVIDENCE)[number];

export const CHECKPOINT_LIMITS = {
  noteCharacters: 4000,
  commandCharacters: 1000,
  cwdCharacters: 512,
  remoteCharacters: 256,
  maxRemotes: 8,
  maxChecks: 32,
  maxAssets: 32,
  assetPathCharacters: 512,
  assetBytes: 128 * 1024 * 1024,
  branchCharacters: 256,
  idCharacters: 256,
  mediaTypeCharacters: 128,
} as const;

export interface CheckpointSubject {
  vcs: "git";
  objectFormat: CheckpointObjectFormat;
  /** Full Git commit OID (40 hex chars for sha1, 64 for sha256). */
  head: string;
  /** Full merge-base Git commit OID, or null when unavailable (`base_unknown`). */
  base: string | null;
  /** Sanitized remote hints (`host/owner/repo`), never credentials or local paths. */
  remotes: string[];
  /** Current branch name, or null when detached. */
  branch: string | null;
  /** True when the worktree had tracked or untracked changes at capture time. */
  dirty: boolean;
}

export interface CheckpointCheck {
  command: string;
  /** Repo-relative POSIX directory where the command ran (`.` for repo root). */
  cwd: string;
  exitCode: number;
  /** Full `subject.head` OID when clean before and after the run; otherwise null. */
  revision: string | null;
  evidence: CheckpointCheckEvidence;
  durationMs: number;
}

export interface CheckpointAsset {
  /** Repo-relative POSIX path inside the worktree. */
  path: string;
  sha256: string;
  mediaType: string;
  byteSize: number;
  /** Matching Git blob OID when clean/tracked at HEAD, or null. */
  gitBlob: string | null;
}

export interface CheckpointSessionSource {
  kind: "session";
  harness: string;
  nativeSessionId: string;
  model: string | null;
}

/** Reserved source arm for cloud or remote agent runs (Codex Cloud, Devin, Managed Agents). */
export interface CheckpointRunSource {
  kind: "run";
  provider: string;
  runId: string;
  attempt: string | null;
  model: string | null;
}

export type CheckpointSource = CheckpointSessionSource | CheckpointRunSource;

export interface ScoutCheckpoint {
  schema: typeof CHECKPOINT_SCHEMA;
  createdAt: number;
  subject: CheckpointSubject;
  checks: CheckpointCheck[];
  assets: CheckpointAsset[];
  source: CheckpointSource | null;
  note: string | null;
  missing: CheckpointMissingFlag[];
}

export type CheckpointValidationResult =
  | { ok: true; checkpoint: ScoutCheckpoint }
  | { ok: false; errors: string[] };

const SHA1_HEX_PATTERN = /^[a-f0-9]{40}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;

const FORBIDDEN_PATH_SEGMENT_PATTERN =
  /^(\.env[^/]*|\.git|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.config|\.codex|\.claude|\.gemini|\.kimi-code|\.openscout|\.scout|keys?|keychains?|\.credentials|\.secrets|\.docker|credentials?|secrets?|sessions|transcripts|\.local|\.opencode|\.pi|\.grok|node_modules)$/;
const FORBIDDEN_BASENAME_SECRET_PATTERN = /(?:^|[._-])(?:credentials?|secrets?|tokens?)(?:[._-]|$)/i;
const FORBIDDEN_KEY_EXT_PATTERN = /\.(?:pem|key|p12|pfx|keystore)$/i;
const FORBIDDEN_EXACT_BASENAME_PATTERN =
  /^(?:id_rsa|id_ed25519|id_dsa|id_ecdsa|authorized_keys|known_hosts|\.npmrc|\.netrc|\.pypirc)$/i;

const MISSING_FLAG_SET = new Set<string>(CHECKPOINT_MISSING_FLAGS);
const OBJECT_FORMAT_SET = new Set<string>(CHECKPOINT_OBJECT_FORMATS);

export function isFullGitOid(value: string, format: CheckpointObjectFormat): boolean {
  return format === "sha256" ? SHA256_HEX_PATTERN.test(value) : SHA1_HEX_PATTERN.test(value);
}

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX_PATTERN.test(value);
}

/**
 * Matches Scout Show's path guard (`assertShowPath`) on any POSIX or Windows path.
 * Check both repo-relative and resolved paths before attaching an asset.
 */
export function isForbiddenCheckpointPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const base = segments[segments.length - 1] ?? "";
  if (segments.some((segment) => FORBIDDEN_PATH_SEGMENT_PATTERN.test(segment.toLowerCase()))) {
    return true;
  }
  if (
    FORBIDDEN_BASENAME_SECRET_PATTERN.test(base) ||
    FORBIDDEN_KEY_EXT_PATTERN.test(normalized) ||
    FORBIDDEN_EXACT_BASENAME_PATTERN.test(base)
  ) {
    return true;
  }
  return false;
}

/**
 * Validates a repo-relative POSIX path for checkpoint assets.
 * Rejects absolute paths, Windows drives, backslashes, `..` traversal, control chars,
 * and forbidden secret/runtime segments.
 */
export function isSafeCheckpointAssetPath(value: string): boolean {
  if (!value || value.length > CHECKPOINT_LIMITS.assetPathCharacters) return false;
  if (CONTROL_CHAR_PATTERN.test(value)) return false;
  if (value.startsWith("/") || value.includes("\\") || WINDOWS_DRIVE_PATTERN.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  if (isForbiddenCheckpointPath(value)) return false;
  return true;
}

/**
 * Validates a repo-relative POSIX directory for check execution (`"."` or nested relative path).
 */
export function isSafeCheckpointCwd(value: string): boolean {
  if (!value || value.length > CHECKPOINT_LIMITS.cwdCharacters) return false;
  if (CONTROL_CHAR_PATTERN.test(value)) return false;
  if (value === ".") return true;
  if (value.startsWith("/") || value.includes("\\") || WINDOWS_DRIVE_PATTERN.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return true;
}

/**
 * Normalizes a Git remote URL into a publish-safe `host/owner/repo` hint.
 * Strips credentials, schemes, query/hash fragments, and trailing `.git`.
 * Returns `null` for local filesystem paths, `file://` URLs, or malformed values.
 */
export function sanitizeGitRemoteHint(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("~") ||
    trimmed.toLowerCase().startsWith("file://") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return null;
  }

  let host = "";
  let pathPart = "";

  // SCP-like syntax: [user@]host:owner/repo[.git]
  const scpMatch = /^(?:[^@\s/]+@)?([a-zA-Z0-9.-]+):([^/\s].*)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    host = (scpMatch[1] ?? "").toLowerCase();
    pathPart = scpMatch[2] ?? "";
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!["http:", "https:", "ssh:", "git:"].includes(parsed.protocol)) {
      return null;
    }
    host = parsed.hostname.toLowerCase();
    pathPart = parsed.pathname.replace(/^\/+/, "");
  }

  if (!host || host === "localhost" || host.endsWith(".local")) return null;
  // Reject raw IPv4/IPv6 loopback or LAN addresses as remote hints.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return null;

  const cleanedPath = pathPart
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!cleanedPath || cleanedPath.includes("..")) return null;

  const hint = `${host}/${cleanedPath}`;
  if (hint.length > CHECKPOINT_LIMITS.remoteCharacters) return null;
  return hint;
}

/**
 * Computes canonical missing flags from the checkpoint's subject and checks.
 */
export function deriveCheckpointMissingFlags(
  subject: Pick<CheckpointSubject, "base" | "dirty">,
  checks: readonly Pick<CheckpointCheck, "revision">[],
): CheckpointMissingFlag[] {
  const flags: CheckpointMissingFlag[] = [];
  if (subject.base === null) flags.push("base_unknown");
  if (checks.length === 0) flags.push("no_checks");
  if (subject.dirty) flags.push("worktree_dirty");
  if (checks.some((check) => check.revision === null)) flags.push("check_unbound");
  return flags;
}

/**
 * Serializes a checkpoint with deterministic key order and a trailing newline
 * so its SHA-256 hash is stable across runs.
 */
export function serializeCheckpoint(checkpoint: ScoutCheckpoint): string {
  const canonical: ScoutCheckpoint = {
    schema: CHECKPOINT_SCHEMA,
    createdAt: checkpoint.createdAt,
    subject: {
      vcs: "git",
      objectFormat: checkpoint.subject.objectFormat,
      head: checkpoint.subject.head,
      base: checkpoint.subject.base,
      remotes: [...checkpoint.subject.remotes],
      branch: checkpoint.subject.branch,
      dirty: checkpoint.subject.dirty,
    },
    checks: checkpoint.checks.map((check) => ({
      command: check.command,
      cwd: check.cwd,
      exitCode: check.exitCode,
      revision: check.revision,
      evidence: check.evidence,
      durationMs: check.durationMs,
    })),
    assets: checkpoint.assets.map((asset) => ({
      path: asset.path,
      sha256: asset.sha256,
      mediaType: asset.mediaType,
      byteSize: asset.byteSize,
      gitBlob: asset.gitBlob,
    })),
    source:
      checkpoint.source === null
        ? null
        : checkpoint.source.kind === "session"
          ? {
              kind: "session",
              harness: checkpoint.source.harness,
              nativeSessionId: checkpoint.source.nativeSessionId,
              model: checkpoint.source.model,
            }
          : {
              kind: "run",
              provider: checkpoint.source.provider,
              runId: checkpoint.source.runId,
              attempt: checkpoint.source.attempt,
              model: checkpoint.source.model,
            },
    note: checkpoint.note,
    missing: [...checkpoint.missing],
  };

  return `${JSON.stringify(canonical, null, 2)}\n`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "schema",
  "createdAt",
  "subject",
  "checks",
  "assets",
  "source",
  "note",
  "missing",
]);

export function validateCheckpoint(input: unknown): CheckpointValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["checkpoint must be a JSON object"] };
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`unexpected top-level field: ${key}`);
    }
  }

  if (input.schema !== CHECKPOINT_SCHEMA) {
    errors.push(`schema must be ${CHECKPOINT_SCHEMA}`);
  }

  if (typeof input.createdAt !== "number" || !Number.isInteger(input.createdAt) || input.createdAt <= 0) {
    errors.push("createdAt must be a positive integer epoch timestamp in ms");
  }

  // Subject
  let objectFormat: CheckpointObjectFormat = "sha1";
  let head = "";
  let base: string | null = null;
  let dirty = false;
  let remotes: string[] = [];
  let branch: string | null = null;

  if (!isPlainObject(input.subject)) {
    errors.push("subject must be an object");
  } else {
    const s = input.subject;
    if (s.vcs !== "git") errors.push("subject.vcs must be 'git'");
    if (typeof s.objectFormat !== "string" || !OBJECT_FORMAT_SET.has(s.objectFormat)) {
      errors.push("subject.objectFormat must be 'sha1' or 'sha256'");
    } else {
      objectFormat = s.objectFormat as CheckpointObjectFormat;
    }

    if (typeof s.head !== "string" || !isFullGitOid(s.head, objectFormat)) {
      errors.push(`subject.head must be a full ${objectFormat} Git OID`);
    } else {
      head = s.head;
    }

    if (s.base !== null) {
      if (typeof s.base !== "string" || !isFullGitOid(s.base, objectFormat)) {
        errors.push(`subject.base must be null or a full ${objectFormat} Git OID`);
      } else {
        base = s.base;
      }
    }

    if (!Array.isArray(s.remotes)) {
      errors.push("subject.remotes must be an array");
    } else {
      if (s.remotes.length > CHECKPOINT_LIMITS.maxRemotes) {
        errors.push(`subject.remotes exceeds max (${CHECKPOINT_LIMITS.maxRemotes})`);
      }
      remotes = [];
      for (let i = 0; i < s.remotes.length; i += 1) {
        const entry = s.remotes[i];
        if (
          typeof entry !== "string" ||
          !entry.trim() ||
          entry.length > CHECKPOINT_LIMITS.remoteCharacters ||
          CONTROL_CHAR_PATTERN.test(entry) ||
          entry.includes("@") ||
          entry.includes("://") ||
          entry.startsWith("/")
        ) {
          errors.push(`subject.remotes[${i}] must be a sanitized host/owner/repo hint`);
        } else {
          remotes.push(entry);
        }
      }
    }

    if (s.branch !== null) {
      if (
        typeof s.branch !== "string" ||
        !s.branch.trim() ||
        s.branch.length > CHECKPOINT_LIMITS.branchCharacters ||
        CONTROL_CHAR_PATTERN.test(s.branch)
      ) {
        errors.push("subject.branch must be null or a valid branch name");
      } else {
        branch = s.branch;
      }
    }

    if (typeof s.dirty !== "boolean") {
      errors.push("subject.dirty must be a boolean");
    } else {
      dirty = s.dirty;
    }
  }

  // Checks
  const checks: CheckpointCheck[] = [];
  if (!Array.isArray(input.checks)) {
    errors.push("checks must be an array");
  } else {
    if (input.checks.length > CHECKPOINT_LIMITS.maxChecks) {
      errors.push(`checks exceeds max (${CHECKPOINT_LIMITS.maxChecks})`);
    }
    for (let i = 0; i < input.checks.length; i += 1) {
      const entry = input.checks[i];
      if (!isPlainObject(entry)) {
        errors.push(`checks[${i}] must be an object`);
        continue;
      }
      if (
        typeof entry.command !== "string" ||
        !entry.command.trim() ||
        entry.command.length > CHECKPOINT_LIMITS.commandCharacters ||
        CONTROL_CHAR_PATTERN.test(entry.command)
      ) {
        errors.push(`checks[${i}].command must be a non-empty bounded string`);
      }
      if (typeof entry.cwd !== "string" || !isSafeCheckpointCwd(entry.cwd)) {
        errors.push(`checks[${i}].cwd must be '.' or a safe repo-relative path`);
      }
      if (typeof entry.exitCode !== "number" || !Number.isInteger(entry.exitCode)) {
        errors.push(`checks[${i}].exitCode must be an integer`);
      }
      if (entry.revision !== null) {
        if (typeof entry.revision !== "string" || !isFullGitOid(entry.revision, objectFormat)) {
          errors.push(`checks[${i}].revision must be null or a full ${objectFormat} Git OID`);
        } else if (head && entry.revision !== head) {
          errors.push(`checks[${i}].revision must match subject.head when bound`);
        }
      }
      if (entry.evidence !== "observed") {
        errors.push(`checks[${i}].evidence must be 'observed' in v1`);
      }
      if (
        typeof entry.durationMs !== "number" ||
        !Number.isInteger(entry.durationMs) ||
        entry.durationMs < 0
      ) {
        errors.push(`checks[${i}].durationMs must be a non-negative integer`);
      }
      if (
        typeof entry.command === "string" &&
        typeof entry.cwd === "string" &&
        typeof entry.exitCode === "number" &&
        (entry.revision === null || typeof entry.revision === "string") &&
        entry.evidence === "observed" &&
        typeof entry.durationMs === "number"
      ) {
        checks.push({
          command: entry.command,
          cwd: entry.cwd,
          exitCode: entry.exitCode,
          revision: entry.revision,
          evidence: "observed",
          durationMs: entry.durationMs,
        });
      }
    }
  }

  // Assets
  const assets: CheckpointAsset[] = [];
  const seenAssetPaths = new Set<string>();
  if (!Array.isArray(input.assets)) {
    errors.push("assets must be an array");
  } else {
    if (input.assets.length > CHECKPOINT_LIMITS.maxAssets) {
      errors.push(`assets exceeds max (${CHECKPOINT_LIMITS.maxAssets})`);
    }
    for (let i = 0; i < input.assets.length; i += 1) {
      const entry = input.assets[i];
      if (!isPlainObject(entry)) {
        errors.push(`assets[${i}] must be an object`);
        continue;
      }
      if (typeof entry.path !== "string" || !isSafeCheckpointAssetPath(entry.path)) {
        errors.push(`assets[${i}].path must be a safe repo-relative path`);
      } else if (seenAssetPaths.has(entry.path)) {
        errors.push(`assets[${i}].path is duplicated: ${entry.path}`);
      } else {
        seenAssetPaths.add(entry.path);
      }

      if (typeof entry.sha256 !== "string" || !isSha256Hex(entry.sha256)) {
        errors.push(`assets[${i}].sha256 must be a 64-char lowercase hex sha256`);
      }
      if (
        typeof entry.mediaType !== "string" ||
        !entry.mediaType.trim() ||
        entry.mediaType.length > CHECKPOINT_LIMITS.mediaTypeCharacters ||
        CONTROL_CHAR_PATTERN.test(entry.mediaType)
      ) {
        errors.push(`assets[${i}].mediaType must be a non-empty MIME type string`);
      }
      if (
        typeof entry.byteSize !== "number" ||
        !Number.isInteger(entry.byteSize) ||
        entry.byteSize < 0 ||
        entry.byteSize > CHECKPOINT_LIMITS.assetBytes
      ) {
        errors.push(`assets[${i}].byteSize must be between 0 and ${CHECKPOINT_LIMITS.assetBytes}`);
      }
      if (entry.gitBlob !== null) {
        if (typeof entry.gitBlob !== "string" || !isFullGitOid(entry.gitBlob, objectFormat)) {
          errors.push(`assets[${i}].gitBlob must be null or a full ${objectFormat} Git OID`);
        }
      }
      if (
        typeof entry.path === "string" &&
        typeof entry.sha256 === "string" &&
        typeof entry.mediaType === "string" &&
        typeof entry.byteSize === "number" &&
        (entry.gitBlob === null || typeof entry.gitBlob === "string")
      ) {
        assets.push({
          path: entry.path,
          sha256: entry.sha256,
          mediaType: entry.mediaType,
          byteSize: entry.byteSize,
          gitBlob: entry.gitBlob,
        });
      }
    }
  }

  // Source
  let source: CheckpointSource | null = null;
  if (input.source !== null) {
    if (!isPlainObject(input.source)) {
      errors.push("source must be null or an object");
    } else if (input.source.kind === "session") {
      const src = input.source;
      if (
        typeof src.harness !== "string" ||
        !src.harness.trim() ||
        src.harness.length > CHECKPOINT_LIMITS.idCharacters ||
        CONTROL_CHAR_PATTERN.test(src.harness)
      ) {
        errors.push("source.harness must be a non-empty bounded string");
      }
      if (
        typeof src.nativeSessionId !== "string" ||
        !src.nativeSessionId.trim() ||
        src.nativeSessionId.length > CHECKPOINT_LIMITS.idCharacters ||
        CONTROL_CHAR_PATTERN.test(src.nativeSessionId)
      ) {
        errors.push("source.nativeSessionId must be a non-empty bounded string");
      }
      if (
        src.model !== null &&
        (typeof src.model !== "string" ||
          !src.model.trim() ||
          src.model.length > CHECKPOINT_LIMITS.idCharacters ||
          CONTROL_CHAR_PATTERN.test(src.model))
      ) {
        errors.push("source.model must be null or a non-empty bounded string");
      }
      if (
        typeof src.harness === "string" &&
        typeof src.nativeSessionId === "string" &&
        (src.model === null || typeof src.model === "string")
      ) {
        source = {
          kind: "session",
          harness: src.harness,
          nativeSessionId: src.nativeSessionId,
          model: src.model,
        };
      }
    } else if (input.source.kind === "run") {
      const src = input.source;
      if (
        typeof src.provider !== "string" ||
        !src.provider.trim() ||
        src.provider.length > CHECKPOINT_LIMITS.idCharacters ||
        CONTROL_CHAR_PATTERN.test(src.provider)
      ) {
        errors.push("source.provider must be a non-empty bounded string");
      }
      if (
        typeof src.runId !== "string" ||
        !src.runId.trim() ||
        src.runId.length > CHECKPOINT_LIMITS.idCharacters ||
        CONTROL_CHAR_PATTERN.test(src.runId)
      ) {
        errors.push("source.runId must be a non-empty bounded string");
      }
      if (
        src.attempt !== null &&
        (typeof src.attempt !== "string" ||
          !src.attempt.trim() ||
          src.attempt.length > CHECKPOINT_LIMITS.idCharacters ||
          CONTROL_CHAR_PATTERN.test(src.attempt))
      ) {
        errors.push("source.attempt must be null or a non-empty bounded string");
      }
      if (
        src.model !== null &&
        (typeof src.model !== "string" ||
          !src.model.trim() ||
          src.model.length > CHECKPOINT_LIMITS.idCharacters ||
          CONTROL_CHAR_PATTERN.test(src.model))
      ) {
        errors.push("source.model must be null or a non-empty bounded string");
      }
      if (
        typeof src.provider === "string" &&
        typeof src.runId === "string" &&
        (src.attempt === null || typeof src.attempt === "string") &&
        (src.model === null || typeof src.model === "string")
      ) {
        source = {
          kind: "run",
          provider: src.provider,
          runId: src.runId,
          attempt: src.attempt,
          model: src.model,
        };
      }
    } else {
      errors.push("source.kind must be 'session' or 'run'");
    }
  }

  // Note
  let note: string | null = null;
  if (input.note !== null) {
    if (typeof input.note !== "string") {
      errors.push("note must be null or a string");
    } else if (input.note.length > CHECKPOINT_LIMITS.noteCharacters) {
      errors.push(`note exceeds max (${CHECKPOINT_LIMITS.noteCharacters} characters)`);
    } else {
      note = input.note;
    }
  }

  // Missing flags
  const missing: CheckpointMissingFlag[] = [];
  const seenMissing = new Set<string>();
  if (!Array.isArray(input.missing)) {
    errors.push("missing must be an array");
  } else {
    for (let i = 0; i < input.missing.length; i += 1) {
      const flag = input.missing[i];
      if (typeof flag !== "string" || !MISSING_FLAG_SET.has(flag)) {
        errors.push(`missing[${i}] is not a valid flag`);
      } else if (seenMissing.has(flag)) {
        errors.push(`missing[${i}] is duplicated: ${flag}`);
      } else {
        seenMissing.add(flag);
        missing.push(flag as CheckpointMissingFlag);
      }
    }

    // Consistency checks against subject + checks
    const expected = new Set(deriveCheckpointMissingFlags({ base, dirty }, checks));
    for (const flag of expected) {
      if (!seenMissing.has(flag)) {
        errors.push(`missing must include '${flag}'`);
      }
    }
    for (const flag of seenMissing) {
      if (!expected.has(flag as CheckpointMissingFlag)) {
        errors.push(`missing should not include '${flag}'`);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    checkpoint: {
      schema: CHECKPOINT_SCHEMA,
      createdAt: input.createdAt as number,
      subject: {
        vcs: "git",
        objectFormat,
        head,
        base,
        remotes,
        branch,
        dirty,
      },
      checks,
      assets,
      source,
      note,
      missing,
    },
  };
}

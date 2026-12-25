import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

/**
 * Portable project identity carried across `POST /v1/mesh/sessions/start` so a
 * caller can pass a local checkout path, a repo name (`scout`), or a remote
 * slug (`org/repo`) and let the receiving host map it to its own local checkout.
 */
export type MeshProjectHint = {
  /** Normalized git origin remote slug, e.g. `github.com/org/repo` or `org/repo`. */
  gitRemote?: string;
  /** Basename / repository folder name, e.g. `scout`. */
  name?: string;
  /** Relative path under the caller's home directory or relative slug, e.g. `dev/org/repo`. */
  relativePath?: string;
};

export type RemoteProjectResolution =
  | { ok: true; projectRoot: string; matchKind: "direct" | "git_remote" | "basename" }
  | { ok: false; reason: "project_unknown"; detail: string }
  | { ok: false; reason: "project_ambiguous"; detail: string; candidates: string[] };

/** A project's origin rarely changes, and one node-state answer reads up to 64 git configs. */
const REMOTE_CACHE_TTL_MS = 15 * 60_000;
/** A project without an origin may be about to get one. */
const NO_REMOTE_CACHE_TTL_MS = 60_000;
const REMOTE_CACHE_MAX_ENTRIES = 256;
const remoteCache = new Map<string, { value: string | null; expiresAt: number }>();

const TRANSIENT_OR_WORKTREE_PATTERNS: readonly RegExp[] = [
  /^\/(?:private\/)?tmp(?:\/|$)/,
  /^\/var\/folders(?:\/|$)/,
  /\/\.(?:claude|codex|scout)\/worktrees(?:\/|$)/,
  /\/worktrees(?:\/|$)/,
  /-worktrees(?:\/|$)/,
  /-bakeoff-[^/]+(?:\/|$)/,
];

function expandHome(input: string, homeDir = homedir()): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return join(homeDir, trimmed.slice(2));
  return trimmed;
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function defaultIsLinkedGitWorktree(dirPath: string): boolean {
  try {
    // A linked git worktree has a `.git` file pointing at the parent repo's
    // `.git/worktrees/<name>` directory, whereas a canonical checkout has a `.git` directory.
    return statSync(join(dirPath, ".git")).isFile();
  } catch {
    return false;
  }
}

/**
 * Normalize a git remote URL or `owner/repo` slug into a canonical lowercase
 * identifier with credentials and `.git` suffix stripped:
 * - `git@github.com:org/repo.git` -> `github.com/org/repo`
 * - `https://token@github.com/org/repo.git` -> `github.com/org/repo`
 * - `ssh://git@github.com:22/org/repo` -> `github.com/org/repo`
 * - `org/repo` -> `org/repo`
 */
export function normalizeGitRemoteSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value || /\s/.test(value)) return null;

  // Strip protocol + optional credentials + optional port.
  const protoMatch = value.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/i);
  if (protoMatch) {
    value = `${protoMatch[1]}/${protoMatch[2]}`;
  } else {
    // SCP-like SSH syntax: [user@]host:path
    const scpMatch = value.match(/^(?:[^/@:\s]+@)?([^/:\s]+):(.+)$/);
    if (scpMatch) {
      value = `${scpMatch[1]}/${scpMatch[2]}`;
    }
  }

  value = value
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();

  const segments = value.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  if (segments.some((seg) => seg === "." || seg === "..")) return null;
  return segments.join("/");
}

/**
 * Compare two normalized (or raw) git remote slugs. Matches exact slugs, or a
 * host-less `owner/repo` slug against a host-qualified `host/owner/repo`.
 */
export function gitRemoteSlugsMatch(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = normalizeGitRemoteSlug(left);
  const b = normalizeGitRemoteSlug(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const aParts = a.split("/");
  const bParts = b.split("/");
  if (aParts.length === 2 && bParts.length >= 3) {
    return bParts.slice(-2).join("/") === a;
  }
  if (bParts.length === 2 && aParts.length >= 3) {
    return aParts.slice(-2).join("/") === b;
  }
  return false;
}

function resolveGitConfigPath(dirPath: string): string | null {
  const dotGit = join(dirPath, ".git");
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      return join(dotGit, "config");
    }
    if (st.isFile()) {
      const content = readFileSync(dotGit, "utf8");
      const match = content.match(/^gitdir:\s*(.+)$/im);
      if (!match?.[1]) return null;
      const gitDir = resolve(dirPath, match[1].trim());
      try {
        const commonDirRaw = readFileSync(join(gitDir, "commondir"), "utf8").trim();
        if (commonDirRaw) {
          return join(resolve(gitDir, commonDirRaw), "config");
        }
      } catch {
        // Fall back to config directly inside gitDir.
      }
      return join(gitDir, "config");
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parse `[remote "origin"]` URL directly from `.git/config` without spawning git.
 */
export function parseGitOriginRemoteFromConfig(configText: string): string | null {
  let inOriginSection = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inOriginSection = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (!inOriginSection) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (key === "url") {
      const url = line.slice(eq + 1).trim();
      return normalizeGitRemoteSlug(url);
    }
  }
  return null;
}

/**
 * Fast synchronous `.git/config` reader for a repository's normalized origin
 * remote slug. Returns null when not a git repository or no origin is configured.
 */
export function readGitOriginRemoteSlug(dirPath: string): string | null {
  const configPath = resolveGitConfigPath(dirPath);
  if (!configPath) return null;
  try {
    const content = readFileSync(configPath, "utf8");
    return parseGitOriginRemoteFromConfig(content);
  } catch {
    return null;
  }
}

/**
 * Bounded TTL-cached wrapper around `readGitOriginRemoteSlug` for frequent
 * read paths like `GET /v1/mesh/node-state`.
 */
export function readGitOriginRemoteSlugCached(dirPath: string, now = Date.now()): string | null {
  const key = resolve(dirPath);
  const hit = remoteCache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.value;
  }
  const value = readGitOriginRemoteSlug(key);
  if (remoteCache.size >= REMOTE_CACHE_MAX_ENTRIES) {
    const oldestKey = remoteCache.keys().next().value;
    if (oldestKey !== undefined) remoteCache.delete(oldestKey);
  }
  remoteCache.set(key, { value, expiresAt: now + (value ? REMOTE_CACHE_TTL_MS : NO_REMOTE_CACHE_TTL_MS) });
  return value;
}

export function clearGitOriginRemoteCache(): void {
  remoteCache.clear();
}

export function isTransientOrWorktreePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return TRANSIENT_OR_WORKTREE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function inferRemoteFromLogicalProjectPath(projectPath: string): string | undefined {
  const trimmed = projectPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.startsWith(".")) {
    return undefined;
  }
  if (/\s/.test(trimmed)) return undefined;
  const segments = trimmed.replace(/\/+$/, "").split("/").filter(Boolean);
  if (segments.length === 2 || (segments.length === 3 && segments[0]!.includes("."))) {
    return normalizeGitRemoteSlug(trimmed) ?? undefined;
  }
  return undefined;
}

function lastSegmentName(projectPath: string): string | undefined {
  const trimmed = projectPath.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "~" || trimmed === "." || trimmed === "..") return undefined;
  const seg = trimmed.split("/").filter(Boolean).pop();
  if (!seg || seg === "~" || seg === "." || seg === "..") return undefined;
  return seg;
}

/**
 * Compute a compact, portable `MeshProjectHint` on the caller side before
 * sending `POST /v1/mesh/sessions/start`. Never leaks local credentials.
 */
export function buildMeshProjectHint(
  projectPath: string,
  options: {
    isDirectory?: (path: string) => boolean;
    readGitRemote?: (path: string) => string | null;
    homeDir?: string;
  } = {},
): MeshProjectHint | undefined {
  const trimmed = projectPath.trim();
  if (!trimmed) return undefined;
  const homeDir = options.homeDir ?? homedir();
  const isDir = options.isDirectory ?? defaultIsDirectory;
  const readRemote = options.readGitRemote ?? readGitOriginRemoteSlug;

  const expanded = expandHome(trimmed, homeDir);
  if (isAbsolute(expanded) && isDir(expanded)) {
    const resolved = resolve(expanded);
    const gitRemote = readRemote(resolved) ?? undefined;
    const name = basename(resolved) || undefined;
    const normalizedHome = resolve(homeDir).replace(/\/+$/, "");
    const relativePath = resolved.startsWith(`${normalizedHome}/`)
      ? resolved.slice(normalizedHome.length + 1)
      : undefined;
    if (!gitRemote && !name && !relativePath) return undefined;
    return {
      ...(gitRemote ? { gitRemote } : {}),
      ...(name ? { name } : {}),
      ...(relativePath ? { relativePath } : {}),
    };
  }

  const inferredRemote = inferRemoteFromLogicalProjectPath(trimmed);
  const name = lastSegmentName(trimmed);
  const relativePath = !trimmed.startsWith("/") && !trimmed.startsWith("~") && trimmed.includes("/")
    ? trimmed.replace(/^\.\/+/, "").replace(/\/+$/, "")
    : undefined;
  if (!inferredRemote && !name && !relativePath) return undefined;
  return {
    ...(inferredRemote ? { gitRemote: inferredRemote } : {}),
    ...(name ? { name } : {}),
    ...(relativePath ? { relativePath } : {}),
  };
}

function preferCanonicalCandidates(
  candidates: readonly string[],
  isWorktree: (path: string) => boolean,
): string[] {
  const canonical = candidates.filter((root) => !isTransientOrWorktreePath(root) && !isWorktree(root));
  return canonical.length > 0 ? canonical : [...candidates];
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * Peer-side project root resolution for `POST /v1/mesh/sessions/start`:
 * 1. Direct local directory fast path (when `projectPath` is absolute or `~`-prefixed and exists here).
 * 2. Exact normalized git remote match against known local checkouts (preferring canonical over worktrees/tmp).
 * 3. Exact basename match (preferring canonical over worktrees/tmp, with `relativePath` suffix tie-breaker).
 * 4. Actionable `project_ambiguous` when multiple distinct checkouts tie; `project_unknown` otherwise.
 */
export function resolveRemoteProjectRoot(input: {
  projectPath: string;
  projectHint?: MeshProjectHint;
  candidateRoots: readonly string[];
  nodeId: string;
  homeDir?: string;
  isDirectory?: (path: string) => boolean;
  readGitRemote?: (path: string) => string | null;
  isWorktree?: (path: string) => boolean;
}): RemoteProjectResolution {
  const homeDir = input.homeDir ?? homedir();
  const isDir = input.isDirectory ?? defaultIsDirectory;
  const readRemote = input.readGitRemote ?? readGitOriginRemoteSlug;
  const isWorktree = input.isWorktree ?? defaultIsLinkedGitWorktree;

  const trimmed = input.projectPath.trim();
  const expanded = expandHome(trimmed, homeDir);
  if (isAbsolute(expanded)) {
    const directRoot = resolve(expanded);
    if (isDir(directRoot)) {
      return { ok: true, projectRoot: directRoot, matchKind: "direct" };
    }
  }

  const existingCandidates = uniqueSorted(
    input.candidateRoots
      .map((root) => root.trim())
      .filter(Boolean)
      .map((root) => resolve(expandHome(root, homeDir)))
      .filter((root) => isDir(root)),
  );

  // Priority 1: Exact normalized git remote match.
  const wantRemote = normalizeGitRemoteSlug(input.projectHint?.gitRemote)
    ?? inferRemoteFromLogicalProjectPath(trimmed)
    ?? null;
  if (wantRemote) {
    const remoteMatches = existingCandidates.filter((root) => gitRemoteSlugsMatch(readRemote(root), wantRemote));
    if (remoteMatches.length > 0) {
      const ranked = preferCanonicalCandidates(remoteMatches, isWorktree);
      if (ranked.length === 1) {
        return { ok: true, projectRoot: ranked[0]!, matchKind: "git_remote" };
      }
      const narrowed = narrowByRelativePath(ranked, input.projectHint?.relativePath);
      if (narrowed.length === 1) {
        return { ok: true, projectRoot: narrowed[0]!, matchKind: "git_remote" };
      }
      return {
        ok: false,
        reason: "project_ambiguous",
        detail: `project "${input.projectPath}" matches multiple checkouts on ${input.nodeId}. Candidates on ${input.nodeId}: ${ranked.join(", ")}`,
        candidates: ranked,
      };
    }
  }

  // Priority 2: Exact basename match.
  const wantName = input.projectHint?.name?.trim() || lastSegmentName(trimmed);
  if (wantName) {
    const nameMatches = existingCandidates.filter((root) => basename(root) === wantName);
    if (nameMatches.length > 0) {
      const ranked = preferCanonicalCandidates(nameMatches, isWorktree);
      if (ranked.length === 1) {
        return { ok: true, projectRoot: ranked[0]!, matchKind: "basename" };
      }
      const narrowed = narrowByRelativePath(ranked, input.projectHint?.relativePath);
      if (narrowed.length === 1) {
        return { ok: true, projectRoot: narrowed[0]!, matchKind: "basename" };
      }
      return {
        ok: false,
        reason: "project_ambiguous",
        detail: `project "${input.projectPath}" matches multiple checkouts on ${input.nodeId}. Candidates on ${input.nodeId}: ${ranked.join(", ")}`,
        candidates: ranked,
      };
    }
  }

  return {
    ok: false,
    reason: "project_unknown",
    detail: `project path ${input.projectPath} does not exist on ${input.nodeId}`,
  };
}

function narrowByRelativePath(candidates: readonly string[], relativePath: string | undefined): string[] {
  const normalized = relativePath?.trim().replace(/^\/+|\/+$/g, "");
  if (!normalized) return [...candidates];
  const suffix = `/${normalized}`;
  const matches = candidates.filter((root) => root.replace(/\\/g, "/").endsWith(suffix));
  return matches.length > 0 ? matches : [...candidates];
}

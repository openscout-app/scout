import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_HINT_MARKERS = [
  ".git",
  ".openscout/project.json",
  "package.json",
  "AGENTS.md",
  "CLAUDE.md",
  "CODEX.md",
  ".claude",
  ".codex",
] as const;

/**
 * Best-effort decode of Claude Code's ~/.claude/projects slug (path slashes → hyphens).
 * Wrong when any single path segment contained `-` at session time (same limitation as Claude's encoding).
 * Always confirm with stat on the decoded path.
 */
export function decodeClaudeProjectsSlug(name: string): string | null {
  if (!name || name === "." || name === "..") {
    return null;
  }
  if (!name.startsWith("-")) {
    return null;
  }
  const tail = name.slice(1);
  if (!tail) {
    return null;
  }
  return `/${tail.replace(/-/g, "/")}`;
}

export function encodeClaudeProjectsSlug(absolutePath: string): string {
  const normalized = resolve(absolutePath);
  return `-${normalized.replace(/^\//, "").replace(/\//g, "-")}`;
}

async function pathExists(pathLike: string): Promise<boolean> {
  try {
    await stat(pathLike);
    return true;
  } catch {
    return false;
  }
}

/** A directory that owns its project, one that only looks like a project, or neither. */
type DirectoryMarker = "root" | "candidate" | "none";

async function readDirectoryMarker(directory: string): Promise<DirectoryMarker> {
  let marker: DirectoryMarker = "none";
  for (const name of PROJECT_HINT_MARKERS) {
    if (!(await pathExists(join(directory, name)))) continue;
    if (name === ".git" || name === ".openscout/project.json") return "root";
    marker = "candidate";
  }
  return marker;
}

/**
 * Resolves path hints to project roots, and looks at each path and directory
 * once per collection. Transcripts repeat a few hundred paths tens of
 * thousands of times, and those paths share most of their parent directories.
 */
class ProjectRootResolver {
  readonly roots = new Set<string>();
  private readonly rootByPath = new Map<string, Promise<string | null>>();
  private readonly markerByDirectory = new Map<string, Promise<DirectoryMarker>>();

  /** Adds the project root for one path, and returns it. Null when the path does not exist. */
  async add(pathLike: string): Promise<string | null> {
    const absolutePath = resolve(pathLike);
    let pending = this.rootByPath.get(absolutePath);
    if (!pending) {
      pending = this.resolveRoot(absolutePath);
      this.rootByPath.set(absolutePath, pending);
    }
    const root = await pending;
    if (root) this.roots.add(root);
    return root;
  }

  private marker(directory: string): Promise<DirectoryMarker> {
    let pending = this.markerByDirectory.get(directory);
    if (!pending) {
      pending = readDirectoryMarker(directory);
      this.markerByDirectory.set(directory, pending);
    }
    return pending;
  }

  private async resolveRoot(absolutePath: string): Promise<string | null> {
    let start: string;
    try {
      const info = await stat(absolutePath);
      if (info.isDirectory()) start = absolutePath;
      else if (info.isFile()) start = dirname(absolutePath);
      else return null;
    } catch {
      return null;
    }

    let current = start;
    let lastCandidate: string | null = null;
    while (true) {
      const marker = await this.marker(current);
      if (marker === "root") return current;
      if (marker === "candidate") lastCandidate = current;
      const parent = dirname(current);
      if (parent === current) return lastCandidate ?? start;
      current = parent;
    }
  }
}

function cursorWorkspaceStoragePath(home: string): string {
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "Cursor", "User", "workspaceStorage");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      return join(appData, "Cursor", "User", "workspaceStorage");
    }
    return join(home, "AppData", "Roaming", "Cursor", "User", "workspaceStorage");
  }
  return join(home, ".config", "Cursor", "User", "workspaceStorage");
}

function collectPathLikeStrings(value: unknown, out: Set<string>, depth: number): void {
  if (depth > 4 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    if (value.startsWith("/") && value.length > 1 && !value.includes("\n") && !value.includes("\0")) {
      out.add(value);
    }
    if (/^[A-Za-z]:[\\/]/.test(value)) {
      out.add(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPathLikeStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectPathLikeStrings(v, out, depth + 1);
    }
  }
}

async function appendCodexHistoryPaths(home: string, resolver: ProjectRootResolver): Promise<void> {
  const candidates = [join(home, ".codex", "history.jsonl"), join(home, ".openai-codex", "history.jsonl")];
  const maxLines = 2500;
  const maxBytes = 4 * 1024 * 1024;

  for (const filePath of candidates) {
    let st;
    try {
      st = await stat(filePath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > maxBytes) {
      continue;
    }

    let body: string;
    try {
      body = await readFile(filePath, "utf8");
    } catch {
      continue;
    }

    let lineCount = 0;
    for (const line of body.split("\n")) {
      if (lineCount++ > maxLines) {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const extracted = new Set<string>();
        collectPathLikeStrings(parsed, extracted, 0);
        for (const p of extracted) {
          await resolver.add(p);
        }
      } catch {
        continue;
      }
    }
  }
}

async function appendCursorWorkspacePaths(home: string, resolver: ProjectRootResolver): Promise<void> {
  const base = cursorWorkspaceStoragePath(home);
  let ids: string[] = [];
  try {
    ids = await readdir(base);
  } catch {
    return;
  }

  for (const id of ids) {
    const workspaceJsonPath = join(base, id, "workspace.json");
    let raw: string;
    try {
      raw = await readFile(workspaceJsonPath, "utf8");
    } catch {
      continue;
    }

    let doc: { folder?: string; workspace?: string };
    try {
      doc = JSON.parse(raw) as { folder?: string; workspace?: string };
    } catch {
      continue;
    }

    if (typeof doc.folder === "string" && doc.folder.startsWith("file://")) {
      try {
        const folderPath = fileURLToPath(doc.folder);
        await resolver.add(folderPath);
      } catch {
        /* ignore */
      }
    }

    if (typeof doc.workspace === "string" && doc.workspace.startsWith("file://")) {
      try {
        const wsFile = fileURLToPath(doc.workspace);
        if (!wsFile.endsWith(".code-workspace")) {
          continue;
        }
        let wsStat;
        try {
          wsStat = await stat(wsFile);
        } catch {
          continue;
        }
        if (!wsStat.isFile()) {
          continue;
        }
        const wsRaw = await readFile(wsFile, "utf8");
        const wsDoc = JSON.parse(wsRaw) as { folders?: Array<{ path?: string }> };
        const wsDir = dirname(wsFile);
        for (const f of wsDoc.folders ?? []) {
          if (typeof f.path !== "string" || !f.path) {
            continue;
          }
          const resolvedPath = resolve(wsDir, f.path);
          await resolver.add(resolvedPath);
        }
      } catch {
        /* ignore */
      }
    }
  }
}

async function appendClaudeProjectSlugs(home: string, resolver: ProjectRootResolver): Promise<void> {
  const projectsDir = join(home, ".claude", "projects");
  let names: string[] = [];
  try {
    names = await readdir(projectsDir, { withFileTypes: false });
  } catch {
    return;
  }

  for (const name of names) {
    const decoded = decodeClaudeProjectsSlug(name);
    if (!decoded) {
      continue;
    }
    await resolver.add(decoded);
  }
}

const CLAUDE_SESSION_MAX_LINES = 400;
const HEAD_READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

/** The first `maxLines` lines of a file, read in chunks so a long transcript is not read to its end. */
async function readHeadLines(filePath: string, maxLines: number): Promise<{ lines: string[]; full: boolean }> {
  const file = await open(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let newlines = 0;
    while (newlines < maxLines) {
      const chunk = Buffer.allocUnsafe(HEAD_READ_CHUNK_BYTES);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      const read = chunk.subarray(0, bytesRead);
      chunks.push(read);
      for (let at = read.indexOf(NEWLINE); at >= 0; at = read.indexOf(NEWLINE, at + 1)) newlines += 1;
    }
    return {
      lines: Buffer.concat(chunks).toString("utf8").split("\n").slice(0, maxLines),
      full: newlines >= maxLines,
    };
  } finally {
    await file.close();
  }
}

/** What one transcript contributed. Holds project roots only, never transcript text. */
type SessionHint = {
  ino: number;
  size: number;
  mtimeMs: number;
  readAt: number;
  /** The line window was filled, so appending to the transcript cannot change its hints. */
  full: boolean;
  roots: string[];
};

const HINT_CACHE_VERSION = 1;
/** A transcript can name a directory that is created later, so read each one again after this long. */
const HINT_CACHE_TTL_MS = 15 * 60_000;
type HintCache = { version: typeof HINT_CACHE_VERSION; sessions: Record<string, SessionHint> };

function isSessionHint(value: unknown): value is SessionHint {
  const hint = value as Partial<SessionHint> | null;
  return typeof hint === "object" && hint !== null
    && typeof hint.ino === "number" && typeof hint.size === "number" && typeof hint.mtimeMs === "number"
    && typeof hint.readAt === "number" && typeof hint.full === "boolean"
    && Array.isArray(hint.roots) && hint.roots.every((root) => typeof root === "string");
}

async function readHintCache(cachePath: string | undefined): Promise<Map<string, SessionHint>> {
  if (!cachePath) return new Map();
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as Partial<HintCache> | null;
    if (parsed?.version !== HINT_CACHE_VERSION || typeof parsed.sessions !== "object" || !parsed.sessions) return new Map();
    return new Map(Object.entries(parsed.sessions).filter(([, hint]) => isSessionHint(hint)));
  } catch {
    return new Map();
  }
}

async function writeHintCache(cachePath: string, sessions: Map<string, SessionHint>): Promise<void> {
  const temporaryPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    const cache: HintCache = { version: HINT_CACHE_VERSION, sessions: Object.fromEntries(sessions) };
    await writeFile(temporaryPath, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, cachePath);
  } catch {
    // The cache only saves work: the next collection reads the transcripts again.
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

function sessionHintIsCurrent(
  hint: SessionHint,
  info: { ino: number; size: number; mtimeMs: number },
  now: number,
): boolean {
  const age = now - hint.readAt;
  if (hint.ino !== info.ino || age < 0 || age > HINT_CACHE_TTL_MS) return false;
  // Transcripts are append-only, so a full window stays as it was read.
  return hint.full ? info.size >= hint.size : info.size === hint.size && info.mtimeMs === hint.mtimeMs;
}

async function appendClaudeSessionPaths(
  home: string,
  resolver: ProjectRootResolver,
  cachePath: string | undefined,
): Promise<void> {
  const projectsDir = join(home, ".claude", "projects");
  const maxProjectDirectories = 200;
  const maxSessionFiles = 400;
  const maxBytesPerFile = 2 * 1024 * 1024;

  let projectNames: string[] = [];
  try {
    projectNames = (await readdir(projectsDir, { withFileTypes: false })).slice(0, maxProjectDirectories);
  } catch {
    return;
  }

  const now = Date.now();
  const cached = await readHintCache(cachePath);
  const current = new Map<string, SessionHint>();
  let changed = false;

  scan: for (const projectName of projectNames) {
    let entries: string[] = [];
    try {
      entries = await readdir(join(projectsDir, projectName), { withFileTypes: false });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (current.size >= maxSessionFiles) {
        break scan;
      }
      if (!entry.endsWith(".jsonl")) {
        continue;
      }

      const sessionPath = join(projectsDir, projectName, entry);
      let info;
      try {
        info = await stat(sessionPath);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size > maxBytesPerFile) {
        continue;
      }

      const known = cached.get(sessionPath);
      if (known && sessionHintIsCurrent(known, info, now)) {
        current.set(sessionPath, known);
        // Resolve again: a root can be deleted, or become part of another project.
        for (const root of known.roots) await resolver.add(root);
        continue;
      }

      const hint: SessionHint = {
        ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, readAt: now, full: false, roots: [],
      };
      current.set(sessionPath, hint);
      changed = true;

      let head;
      try {
        head = await readHeadLines(sessionPath, CLAUDE_SESSION_MAX_LINES);
      } catch {
        current.delete(sessionPath);
        continue;
      }
      hint.full = head.full;

      const extracted = new Set<string>();
      for (const line of head.lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) {
          continue;
        }
        try {
          collectPathLikeStrings(JSON.parse(trimmed) as unknown, extracted, 0);
        } catch {
          continue;
        }
      }
      const roots = new Set<string>();
      for (const pathLike of extracted) {
        const root = await resolver.add(pathLike);
        if (root) roots.add(root);
      }
      hint.roots = [...roots];
    }
  }

  if (cachePath && (changed || current.size !== cached.size)) {
    await writeHintCache(cachePath, current);
  }
}

export type CollectUserProjectHintsOptions = {
  /** Override home (tests). Defaults to `os.homedir()`. */
  home?: string;
  /**
   * A rebuildable file that remembers which project roots each transcript
   * named, so an unchanged transcript is not read again. Omit to read them all.
   */
  cachePath?: string;
};

/**
 * Extra project roots inferred from user-level agent/IDE data (best effort, lossy).
 * Always filter with stat — never trust decoded paths alone.
 */
export async function collectUserLevelProjectRootHints(
  options: CollectUserProjectHintsOptions = {},
): Promise<string[]> {
  const home = options.home ?? homedir();
  const resolver = new ProjectRootResolver();

  try {
    await appendClaudeProjectSlugs(home, resolver);
  } catch {
    /* best-effort */
  }
  try {
    await appendClaudeSessionPaths(home, resolver, options.cachePath);
  } catch {
    /* best-effort */
  }
  try {
    await appendCursorWorkspacePaths(home, resolver);
  } catch {
    /* best-effort: Cursor storage can be unreadable or corrupt */
  }
  try {
    await appendCodexHistoryPaths(home, resolver);
  } catch {
    /* best-effort */
  }

  return Array.from(resolver.roots).sort();
}

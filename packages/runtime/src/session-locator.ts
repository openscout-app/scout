import { claudeProjectRoots, claudeProjectsRoot } from "./claude-projects.js";
/**
 * Locate harness-native sessions on disk (T3 rung for flat session dispatch).
 *
 * A session known to its harness but not to the broker is still addressable:
 * resolve live endpoints first, then fall back here before declaring unknown.
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import * as zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isCodexGuardianReview } from "@openscout/agent-sessions/adapters/codex/topology";
import type { AgentHarness } from "@openscout/protocol";

import {
  SESSION_LOCATOR_HARNESSES,
  defaultAntigravitySessionRoots,
  normalizeSessionLocatorHarness,
} from "./harness-adapter/transcript-descriptors.js";
import { CODEX_BACKGROUND_HOMES, resolveOpenScoutSupportPaths, type CodexBackgroundHome } from "./support-paths.js";
import { expandHomePath } from "./tool-resolution.js";

export type LocatedHarnessSession = {
  harness: AgentHarness;
  nativeSessionId: string;
  cwd: string;
  path: string;
  lastActivityAt: number;
  codexBackgroundHome?: CodexBackgroundHome;
  /** How the id matched (filename, session_meta id, session_meta session_id, …). */
  match: string;
};

export type SessionLocateFailureReason =
  | "session_unknown"
  | "session_ambiguous_harness"
  | "session_cwd_conflict"
  | "session_not_resumable";

export type SessionLocateResult =
  | { ok: true; session: LocatedHarnessSession }
  | {
      ok: false;
      reason: SessionLocateFailureReason;
      detail: string;
      candidates?: LocatedHarnessSession[];
      remediation?: string;
    };

export type SessionLocateInput = {
  nativeSessionId: string;
  harness?: AgentHarness | string | null;
  /** Caller-supplied project/cwd (--project). Required for Codex when store cwd missing. */
  projectPath?: string | null;
  /**
   * Where the caller happens to be. Used only when the store has no cwd and
   * no project was named. It is never compared with the session's own cwd: a
   * session is reachable from any folder.
   */
  fallbackCwd?: string | null;
  homeDir?: string;
  /** Test seam: override roots instead of ~/.codex/sessions, ~/.claude/projects, and ~/.gemini/antigravity*. */
  codexSessionsRoot?: string;
  claudeProjectsRoot?: string;
  antigravityRoots?: string[];
};

const CODEX_HARNESS: AgentHarness = SESSION_LOCATOR_HARNESSES.codex;
const CLAUDE_HARNESS: AgentHarness = SESSION_LOCATOR_HARNESSES.claude;
const ANTIGRAVITY_HARNESS: AgentHarness = SESSION_LOCATOR_HARNESSES.antigravity;
const ANTIGRAVITY_SESSION_ID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

function normalizeSessionId(value: string): string {
  return value.trim();
}

function pathExists(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function safeStatMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function walkFiles(root: string, predicate: (name: string) => boolean, into: string[] = [], depth = 0): string[] {
  if (depth > 8 || !pathExists(root)) return into;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return into;
  }
  for (const name of entries) {
    if (name === "." || name === ".." || name.startsWith(".")) continue;
    const full = join(root, name);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      walkFiles(full, predicate, into, depth + 1);
    } else if (predicate(name)) {
      into.push(full);
    }
  }
  return into;
}

const SESSION_HEAD_BYTES = 256_000;

function readFirstJsonlRecords(path: string, maxLines = 8): unknown[] {
  let text: string;
  try {
    // Session meta is always near the top. Read only the head: a lookup visits
    // every transcript on the host, and they run to gigabytes in total.
    const fd = openSync(path, "r");
    try {
      const head = Buffer.allocUnsafe(SESSION_HEAD_BYTES);
      const data = head.subarray(0, readSync(fd, head, 0, head.length, 0));
      text = path.endsWith(".zst")
        ? zlib.zstdDecompressSync(data, { finishFlush: zlib.constants.ZSTD_e_flush, maxOutputLength: 4 * 1024 * 1024 })
            .toString("utf8", 0, SESSION_HEAD_BYTES)
        : data.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  const records: unknown[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (records.length >= maxLines) break;
  }
  return records;
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function extractCodexMeta(path: string): { ids: string[]; cwd?: string } {
  const ids = new Set<string>();
  const base = basename(path);
  // rollout-…-<uuid>.jsonl
  const fromName = base.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  if (fromName?.[1]) ids.add(fromName[1]);

  let cwd: string | undefined;
  for (const record of readFirstJsonlRecords(path)) {
    if (!record || typeof record !== "object") continue;
    const type = stringField(record, "type");
    const payload = (record as { payload?: unknown }).payload;
    if (type === "session_meta" || type === "session_start") {
      if (isCodexGuardianReview(payload)) return { ids: [] };
      for (const key of ["id", "session_id", "sessionId", "thread_id", "threadId"] as const) {
        const id = stringField(payload, key) ?? stringField(record, key);
        if (id) ids.add(id);
      }
      cwd = stringField(payload, "cwd") ?? stringField(record, "cwd") ?? cwd;
    }
  }
  return { ids: [...ids], ...(cwd ? { cwd } : {}) };
}

function extractClaudeMeta(path: string, mirror: boolean): { ids: string[]; cwd?: string } {
  const ids = new Set<string>();
  const base = basename(path, ".jsonl");
  if (base) ids.add(base);

  let cwd: string | undefined;
  for (const record of readFirstJsonlRecords(path, 12)) {
    if (!record || typeof record !== "object") continue;
    for (const key of ["sessionId", "session_id", "id"] as const) {
      const id = stringField(record, key);
      if (id) ids.add(id);
    }
    const cwdValue = stringField(record, "cwd");
    if (cwdValue) cwd = cwdValue;
  }

  // Claude stores under ~/.claude/projects/<slug>/<id>.jsonl — slug encodes cwd.
  const parent = basename(resolve(path, ".."));
  if (!mirror && parent.startsWith("-")) {
    // e.g. -Users-me-dev-project → /Users/me/dev/project (best-effort)
    const guessed = parent.replace(/^-/, "/").replace(/-/g, "/");
    if (guessed.startsWith("/") && guessed.length > 1 && pathIsDirectory(guessed)) {
      cwd = cwd ?? guessed;
    }
  }

  return { ids: [...ids], ...(cwd ? { cwd } : {}) };
}

function locateCodexSessions(root: string, nativeSessionId: string, codexBackgroundHome?: CodexBackgroundHome): LocatedHarnessSession[] {
  if (!pathExists(root)) return [];
  const needle = normalizeSessionId(nativeSessionId).toLowerCase();
  // Managed Codex rollouts use the thread id as their suffix. Never read
  // every background transcript just to resolve a single reply.
  const suffix = codexBackgroundHome ? `-${needle}.jsonl` : ".jsonl";
  const files = walkFiles(root, (name) => name.startsWith("rollout-")
    && (name.toLowerCase().endsWith(suffix) || (!!codexBackgroundHome && name.toLowerCase().endsWith(suffix + ".zst"))));
  const hits: LocatedHarnessSession[] = [];
  for (const path of files) {
    const meta = extractCodexMeta(path);
    const matched = meta.ids.find((id) => id.toLowerCase() === needle);
    if (!matched) continue;
    const cwd = meta.cwd?.trim() || "";
    hits.push({
      harness: CODEX_HARNESS,
      ...(codexBackgroundHome ? { codexBackgroundHome } : {}),
      nativeSessionId: matched,
      cwd,
      path,
      lastActivityAt: safeStatMtimeMs(path),
      match: meta.ids[0] === matched && basename(path).includes(matched) ? "filename+meta" : "session_meta",
    });
  }
  return hits;
}

function locateClaudeSessions(root: string, nativeSessionId: string, mirror: boolean): LocatedHarnessSession[] {
  if (!pathExists(root)) return [];
  const needle = normalizeSessionId(nativeSessionId).toLowerCase();
  const files = walkFiles(root, (name) => name.endsWith(".jsonl"));
  const hits: LocatedHarnessSession[] = [];
  for (const path of files) {
    const meta = extractClaudeMeta(path, mirror);
    const matched = meta.ids.find((id) => id.toLowerCase() === needle);
    if (!matched) continue;
    hits.push({
      harness: CLAUDE_HARNESS,
      nativeSessionId: matched,
      cwd: meta.cwd?.trim() || "",
      path,
      lastActivityAt: safeStatMtimeMs(path),
      match: basename(path, ".jsonl").toLowerCase() === needle ? "filename" : "jsonl",
    });
  }
  return hits;
}

function antigravityWorkspaceCwd(root: string, sessionId: string): string {
  const dbPath = join(root, "conversation_summaries.db");
  if (!pathExists(dbPath)) return "";
  for (const filename of [dbPath, `${pathToFileURL(dbPath).href}?immutable=1`]) {
    let db: Database | undefined;
    try {
      db = new Database(filename, { readonly: true, create: false });
      const row = db.query("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?").get(sessionId) as { workspace_uris?: string | null } | null;
      if (row?.workspace_uris) {
        const parsed: unknown = JSON.parse(row.workspace_uris);
        if (Array.isArray(parsed)) {
          for (const uri of parsed) {
            if (typeof uri === "string" && uri.startsWith("file://")) {
              return fileURLToPath(uri);
            }
          }
        }
      }
      break;
    } catch {
      // Missing, locked, or sandboxed WAL index tries immutable URI fallback next.
    } finally {
      db?.close();
    }
  }
  return "";
}

function locateAntigravitySessions(roots: readonly string[], nativeSessionId: string): LocatedHarnessSession[] {
  const trimmed = normalizeSessionId(nativeSessionId);
  if (!ANTIGRAVITY_SESSION_ID_RE.test(trimmed)) return [];
  const hits: LocatedHarnessSession[] = [];
  for (const root of roots) {
    const transcriptPath = join(root, "brain", trimmed, ".system_generated", "logs", "transcript.jsonl");
    const convDbPath = join(root, "conversations", `${trimmed}.db`);
    let stat = statSync(transcriptPath, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      hits.push({
        harness: ANTIGRAVITY_HARNESS,
        nativeSessionId: trimmed,
        cwd: antigravityWorkspaceCwd(root, trimmed),
        path: transcriptPath,
        lastActivityAt: stat.mtimeMs,
        match: "brain_dir",
      });
      continue;
    }
    stat = statSync(convDbPath, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size > 0) {
      hits.push({
        harness: ANTIGRAVITY_HARNESS,
        nativeSessionId: trimmed,
        cwd: antigravityWorkspaceCwd(root, trimmed),
        path: convDbPath,
        lastActivityAt: stat.mtimeMs,
        match: "conversations_db",
      });
    }
  }
  return hits;
}

function normalizeHarness(value: string | null | undefined): AgentHarness | undefined {
  return normalizeSessionLocatorHarness(value);
}

function pathsEqual(left: string, right: string): boolean {
  try {
    return resolve(expandHomePath(left)) === resolve(expandHomePath(right));
  } catch {
    return left === right;
  }
}

/**
 * Locate one exact harness session on disk.
 * Prefer harness-qualified lookups; fail closed on multi-harness hits.
 */
export function locateHarnessSession(input: SessionLocateInput): SessionLocateResult {
  const nativeSessionId = normalizeSessionId(input.nativeSessionId);
  if (!nativeSessionId) {
    return {
      ok: false,
      reason: "session_unknown",
      detail: "session id is empty",
      remediation: "pass session:<harness>:<native-id>",
    };
  }

  const home = input.homeDir?.trim() || homedir();
  const codexRoot = input.codexSessionsRoot?.trim() || join(home, ".codex", "sessions");
  const antigravityRoots = input.antigravityRoots ?? defaultAntigravityRoots(home);
  const requestedHarness = normalizeHarness(input.harness ?? undefined);
  const projectPath = input.projectPath?.trim() || undefined;

  const candidates: LocatedHarnessSession[] = [];
  if (!requestedHarness || requestedHarness === CODEX_HARNESS) {
    candidates.push(...locateCodexSessions(codexRoot, nativeSessionId));
    // A root override is an isolation boundary. Only the default lookup can
    // fall back to this instance's own background stores.
    if (!candidates.length && !input.codexSessionsRoot && !input.homeDir) {
      const runtime = resolveOpenScoutSupportPaths().runtimeDirectory;
      for (const store of CODEX_BACKGROUND_HOMES) {
        candidates.push(...locateCodexSessions(join(runtime, store, "sessions"), nativeSessionId, store));
      }
    }
  }
  if (!requestedHarness || requestedHarness === CLAUDE_HARNESS) {
    for (const { root, mirror } of claudeProjectRoots(home, input.claudeProjectsRoot?.trim())) {
      candidates.push(...locateClaudeSessions(root, nativeSessionId, mirror));
    }
  }
  if (!requestedHarness || requestedHarness === ANTIGRAVITY_HARNESS) {
    candidates.push(...locateAntigravitySessions(antigravityRoots, nativeSessionId));
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      reason: "session_unknown",
      detail: `no harness session store entry for ${nativeSessionId}`,
      remediation: requestedHarness
        ? `confirm the id is a ${requestedHarness} session, or pass session:${requestedHarness}:<id>`
        : "pass session:<harness>:<native-id> with --project <cwd> if known",
    };
  }

  const harnesses = [...new Set(candidates.map((c) => c.harness))];
  if (harnesses.length > 1) {
    return {
      ok: false,
      reason: "session_ambiguous_harness",
      detail: `session ${nativeSessionId} matches multiple harnesses: ${harnesses.join(", ")}`,
      candidates,
      remediation: `disambiguate with session:<harness>:${nativeSessionId}`,
    };
  }

  // Prefer most recently active store file.
  candidates.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const session = { ...candidates[0]! };

  // Codex resume requires cwd; prefer store cwd, then the named project,
  // then the caller's own folder.
  const assumedCwd = projectPath ?? (input.fallbackCwd?.trim() || undefined);
  if (!session.cwd && assumedCwd) {
    session.cwd = resolve(expandHomePath(assumedCwd));
  }
  if (session.harness === CODEX_HARNESS && !session.cwd) {
    return {
      ok: false,
      reason: "session_not_resumable",
      detail: `codex session ${nativeSessionId} has no cwd in the rollout and no --project was provided`,
      candidates: [session],
      remediation: `retry with --project <cwd> or session:codex:${nativeSessionId} --project <cwd>`,
    };
  }

  if (projectPath && session.cwd && !pathsEqual(projectPath, session.cwd)) {
    return {
      ok: false,
      reason: "session_cwd_conflict",
      detail: `session cwd ${session.cwd} does not match --project ${resolve(expandHomePath(projectPath))}`,
      candidates: [session],
      remediation: `omit --project, or use --project ${session.cwd}`,
    };
  }

  if (session.cwd) {
    session.cwd = resolve(expandHomePath(session.cwd));
  }

  return { ok: true, session };
}

export function defaultCodexSessionsRoot(homeDir = homedir()): string {
  return join(homeDir, ".codex", "sessions");
}

export function defaultClaudeProjectsRoot(homeDir = homedir()): string {
  return claudeProjectsRoot(homeDir);
}

export function defaultAntigravityRoots(homeDir = homedir()): string[] {
  return defaultAntigravitySessionRoots(homeDir, process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT);
}

/** Slug decoding is lossy; never promote a nonexistent guess to a cwd. */
function pathIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

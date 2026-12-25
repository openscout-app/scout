import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, type Dirent } from "node:fs";
import { open as openFile, readdir, stat, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { emptyIfMissing } from "./discovery-directory.js";
import { isProgressNote } from "@openscout/agent-sessions/adapters/claude-code/progress-notes";
import { classifyClaudeCodePrompt } from "@openscout/agent-sessions/adapters/claude-code/prompt-markup";
import { compactClassifiedPrompt, type ClassifiedPrompt } from "@openscout/agent-sessions";

import { claudeProjectForPath, claudeProjectRoots, claudeProjectsRoot, hubLabelForPath } from "../claude-projects.js";
import { resolveTailThinkingMode } from "../user-config.js";
import { discoverClaudeProcesses } from "./discover.js";
import { formatToolCall, formatToolResult } from "./tool-format.js";
import {
  offsetPastLastNewline,
  readAppended,
  readRange,
  resumePointAt,
  splitLineSpans,
  type ResumePoint,
  type TranscriptFileStat,
} from "./transcript-files.js";
import type {
  DiscoveredProcess,
  DiscoveredTranscript,
  TailContext,
  TailDiscoveryScope,
  TailEvent,
  TailEventKind,
  TranscriptSource,
} from "./types.js";

const SOURCE_NAME = "claude";
const MAX_SUMMARY_LEN = 200;
const DEFAULT_HOT_DISCOVERY_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_SHALLOW_DISCOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEEP_DISCOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HOT_DISCOVERY_LIMIT = 64;
const DEFAULT_SHALLOW_DISCOVERY_LIMIT = 160;
const DEFAULT_DEEP_DISCOVERY_LIMIT = 160;
const HEAD_READ_BYTES = 256 * 1024;
const TAIL_READ_BYTES = 512 * 1024;
const METADATA_CACHE_LIMIT = 512;

type TranscriptMetadata = {
  cwd: string | null;
  sessionId: string | null;
  lastEventAt: number | null;
  aiTitle?: string | null;
  customTitle?: string | null;
  agentName?: string | null;
  title?: string | null;
};

/** Metadata as of the last read, and where the next read of a grown file starts. */
type CachedMetadata = TranscriptFileStat & TranscriptMetadata & {
  resume: ResumePoint | null;
  /** File position of the line `lastEventAt` came from. */
  lastEventStart: number | null;
};

type ClaudeTranscriptFile = TranscriptFileStat & {
  workflowRunId?: string;
  parentSessionId?: string;
  subagentId?: string;
  cwd?: string | null;
};

const metadataCache = new Map<string, CachedMetadata>();

function rememberMetadata(
  file: TranscriptFileStat,
  metadata: Omit<CachedMetadata, keyof TranscriptFileStat>,
): TranscriptMetadata {
  metadataCache.delete(file.path);
  metadataCache.set(file.path, { path: file.path, mtimeMs: file.mtimeMs, size: file.size, ...metadata });
  while (metadataCache.size > METADATA_CACHE_LIMIT) {
    const oldest = metadataCache.keys().next().value;
    if (!oldest) break;
    metadataCache.delete(oldest);
  }
  return metadata;
}

function encodeProjectDir(cwd: string): string {
  // Claude encodes the cwd by replacing "/" with "-" and prefixing the result.
  // Example: /Users/arach/dev/openscout → -Users-arach-dev-openscout
  return cwd.replace(/\//g, "-");
}

function listJsonlFiles(dir: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.filter((entry) => entry.endsWith(".jsonl"));
}

const CLAUDE_SUBAGENT_FILE = /^agent-[a-zA-Z0-9_-]+\.jsonl$/u;

function pickMostRecentJsonl(dir: string): string | null {
  const files = listJsonlFiles(dir);
  if (files.length === 0) return null;
  let best: { name: string; mtime: number } | null = null;
  for (const file of files) {
    try {
      const mtime = statSync(join(dir, file)).mtimeMs;
      if (!best || mtime > best.mtime) best = { name: file, mtime };
    } catch {
      continue;
    }
  }
  return best ? join(dir, best.name) : null;
}

function readPositiveIntEnv(names: string[], fallback: number): number {
  for (const name of names) {
    const raw = Number.parseInt(process.env[name] ?? "", 10);
    if (Number.isFinite(raw) && raw > 0) return raw;
  }
  return fallback;
}

function discoveryWindowMs(scope: TailDiscoveryScope): number {
  const fallback = scope === "hot"
    ? DEFAULT_HOT_DISCOVERY_WINDOW_MS
    : scope === "deep"
      ? DEFAULT_DEEP_DISCOVERY_WINDOW_MS
      : DEFAULT_SHALLOW_DISCOVERY_WINDOW_MS;
  const scopedName = `OPENSCOUT_TAIL_${scope.toUpperCase()}_DISCOVERY_WINDOW_MS`;
  return readPositiveIntEnv([scopedName, "OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS"], fallback);
}

function discoveryLimit(scope: TailDiscoveryScope): number {
  const fallback = scope === "hot"
    ? DEFAULT_HOT_DISCOVERY_LIMIT
    : scope === "deep"
      ? DEFAULT_DEEP_DISCOVERY_LIMIT
      : DEFAULT_SHALLOW_DISCOVERY_LIMIT;
  const scopedName = `OPENSCOUT_TAIL_${scope.toUpperCase()}_DISCOVERY_LIMIT`;
  return readPositiveIntEnv([scopedName, "OPENSCOUT_TAIL_DISCOVERY_LIMIT"], fallback);
}

function readFileHead(filePath: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buffer = new Uint8Array(HEAD_READ_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return Buffer.from(buffer.subarray(0, bytesRead)).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd != null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** The file's last bytes and where they start. */
type FileTail = { bytes: Buffer; start: number };

function readFileTail(file: TranscriptFileStat): FileTail | null {
  let fd: number | null = null;
  try {
    fd = openSync(file.path, "r");
    const start = Math.max(0, file.size - TAIL_READ_BYTES);
    const buffer = Buffer.alloc(Math.min(file.size, TAIL_READ_BYTES));
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    return { bytes: buffer.subarray(0, bytesRead), start };
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** The head and tail in one open, or null when the file cannot be read. */
async function readHeadAndTail(file: TranscriptFileStat): Promise<{ head: string; tail: FileTail } | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await openFile(file.path, "r");
    const start = Math.max(0, file.size - TAIL_READ_BYTES);
    const bytes = await readRange(handle, start, file.size);
    // A small file's tail already holds its head.
    const head = start === 0
      ? bytes.subarray(0, HEAD_READ_BYTES)
      : await readRange(handle, 0, HEAD_READ_BYTES);
    return { head: head.toString("utf8"), tail: { bytes, start } };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function cachedClaudeMetadata(file: TranscriptFileStat): TranscriptMetadata | null {
  const cached = metadataCache.get(file.path);
  return cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size ? cached : null;
}

function readClaudeMetadata(file: TranscriptFileStat): TranscriptMetadata {
  return cachedClaudeMetadata(file)
    ?? buildClaudeMetadata(file, readFileHead(file.path), readFileTail(file));
}

/**
 * As readClaudeMetadata, without blocking the event loop on the reads. A
 * transcript that only grew is read from where the last read stopped.
 */
async function readClaudeMetadataAsync(file: TranscriptFileStat): Promise<TranscriptMetadata> {
  const cached = cachedClaudeMetadata(file);
  if (cached) return cached;
  const extended = await extendClaudeMetadata(file);
  if (extended) return extended;
  const read = await readHeadAndTail(file);
  return buildClaudeMetadata(file, read?.head ?? "", read?.tail ?? null);
}

/** Null when the file has to be read whole: nothing to continue from, or not the same content. */
async function extendClaudeMetadata(file: TranscriptFileStat): Promise<TranscriptMetadata | null> {
  const cached = metadataCache.get(file.path);
  // The head supplies the session id and first folder; without them it is still wanted.
  if (!cached?.resume || !cached.sessionId || !cached.cwd) return null;
  if (file.size <= cached.size || file.size - cached.resume.offset > TAIL_READ_BYTES) return null;
  let appended;
  let handle: FileHandle | null = null;
  try {
    handle = await openFile(file.path, "r");
    appended = await readAppended(handle, cached.resume, file.size);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
  if (!appended) return null;

  const titles: ClaudeTitles = { aiTitle: cached.aiTitle, customTitle: cached.customTitle, agentName: cached.agentName };
  const lines = splitLineSpans(appended.bytes, appended.bytesStart, cached.resume.anchor.length);
  let { lastEventAt, lastEventStart } = cached;
  // Only the file's bounded tail says when its last event was.
  if (lastEventStart !== null && file.size > TAIL_READ_BYTES && lastEventStart <= file.size - TAIL_READ_BYTES) {
    lastEventAt = null;
    lastEventStart = null;
  }
  for (const line of lines) {
    const record = parseJsonRecord(line.text.trim());
    if (!record) continue;
    captureTitle(titles, record);
    const at = pickTimestamp(record);
    if (at !== null) {
      lastEventAt = at;
      lastEventStart = line.start;
    }
  }
  const offset = offsetPastLastNewline(appended.bytes, appended.bytesStart);
  return rememberMetadata(file, {
    cwd: cached.cwd, sessionId: cached.sessionId, lastEventAt, lastEventStart, ...titles, title: mergedTitle(titles),
    resume: offset === null ? cached.resume : resumePointAt(appended.bytes, appended.bytesStart, offset),
  });
}

type ClaudeTitles = Pick<TranscriptMetadata, "aiTitle" | "customTitle" | "agentName">;

function captureTitle(titles: ClaudeTitles, record: Record<string, unknown>): void {
  const key = record.type === "custom-title" ? "customTitle"
    : record.type === "agent-name" ? "agentName" : record.type === "ai-title" ? "aiTitle" : null;
  if (!key) return;
  const value = record[key] ?? record.title;
  if (typeof value === "string" && value.trim()) titles[key] = value.trim();
}

function mergedTitle(titles: ClaudeTitles): string | null {
  return titles.customTitle ?? titles.agentName ?? titles.aiTitle ?? null;
}

function buildClaudeMetadata(
  file: TranscriptFileStat,
  head: string,
  tail: FileTail | null,
): TranscriptMetadata {
  const cached = metadataCache.get(file.path);
  const titles: ClaudeTitles =
    cached && cached.size <= file.size
      ? { aiTitle: cached.aiTitle, customTitle: cached.customTitle, agentName: cached.agentName }
      : {};
  let cwd: string | null = cached && cached.size <= file.size ? cached.cwd : null;
  let sessionId: string | null = null;
  for (const line of head.split(/\r?\n/)) {
    const record = parseJsonRecord(line.trim());
    if (!record) continue;
    if (!cached || cached.size > file.size) captureTitle(titles, record);
    cwd ??= typeof record.cwd === "string" && record.cwd.trim()
      ? record.cwd
      : null;
    sessionId ??=
      typeof record.sessionId === "string" && record.sessionId.trim()
        ? record.sessionId
        : typeof record.session_id === "string" && record.session_id.trim()
          ? record.session_id
          : null;
  }

  const bytes = tail?.bytes ?? Buffer.alloc(0);
  const bytesStart = tail?.start ?? 0;
  // A tail that starts mid-file starts mid-line.
  const firstNewline = bytesStart > 0 ? bytes.indexOf(10) : -1;
  const tailLines = bytesStart > 0 && firstNewline < 0 ? [] : splitLineSpans(bytes, bytesStart, firstNewline + 1);
  let lastEventAt: number | null = null;
  let lastEventStart: number | null = null;
  for (const line of tailLines) {
    const record = parseJsonRecord(line.text.trim());
    if (!record) continue;
    captureTitle(titles, record);
    // Header-only transcripts may acquire cwd beyond the bounded head read.
    cwd ??= typeof record.cwd === "string" && record.cwd.trim() ? record.cwd : null;
    const at = pickTimestamp(record);
    if (at !== null) {
      lastEventAt = at;
      lastEventStart = line.start;
    }
  }

  const offset = offsetPastLastNewline(bytes, bytesStart);
  return rememberMetadata(file, {
    cwd, sessionId, lastEventAt, lastEventStart, ...titles, title: mergedTitle(titles),
    resume: offset === null ? null : resumePointAt(bytes, bytesStart, offset),
  });
}

function decodeProjectDir(dirName: string): string | null {
  if (!dirName.startsWith("-")) return null;
  return `/${dirName.slice(1).replace(/-/g, "/")}`;
}

function projectDirNameForPath(filePath: string): string | null {
  return claudeProjectForPath(filePath)?.folder ?? null;
}

function fallbackCwdForPath(filePath: string): string | null {
  if (hubLabelForPath(filePath)) return null;
  const dirName = projectDirNameForPath(filePath);
  const guessed = dirName ? decodeProjectDir(dirName) : null;
  try {
    return guessed && statSync(guessed).isDirectory() ? guessed : null;
  } catch {
    return null;
  }
}

async function fallbackCwdForPathAsync(filePath: string): Promise<string | null> {
  if (hubLabelForPath(filePath)) return null;
  const dirName = projectDirNameForPath(filePath);
  const guessed = dirName ? decodeProjectDir(dirName) : null;
  if (!guessed) return null;
  try {
    return (await stat(guessed)).isDirectory() ? guessed : null;
  } catch {
    return null;
  }
}

async function listFilesAsync(dir: string, pattern: RegExp): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((entry) => pattern.test(entry));
  } catch (error) {
    return emptyIfMissing(error);
  }
}

/**
 * Session transcripts live directly under each encoded project dir. Claude's
 * child workers live under `<session>/subagents/agent-*.jsonl`; they are
 * distinct active harness sessions and must be surfaced independently rather
 * than being folded into their parent's lane.
 */
async function listRecentClaudeProjectTranscripts(
  root: string,
  scope: TailDiscoveryScope,
): Promise<ClaudeTranscriptFile[]> {
  const cutoff = Date.now() - discoveryWindowMs(scope);
  const found: ClaudeTranscriptFile[] = [];
  const projectDirs = await readdir(root).catch(emptyIfMissing);

  for (const entry of projectDirs) {
    const projectDir = join(root, entry);
    try {
      if (!(await stat(projectDir)).isDirectory()) continue;
    } catch {
      continue;
    }
    const entries: Dirent[] = await readdir(projectDir, { withFileTypes: true }).catch(emptyIfMissing);
    // A session has child transcripts only when a folder carries its name.
    const folders = new Set(entries.filter((item) => !item.isFile()).map((item) => item.name));
    for (const { name: file } of entries) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(projectDir, file);
      try {
        const stats = await stat(path);
        const session = basename(path, ".jsonl");
        const subagentsDir = join(projectDir, session, "subagents");
        const activeSubagents: Array<{ path: string; mtimeMs: number; size: number; id: string; workflowRunId?: string }> = [];
        const directories: Array<{ path: string; workflowRunId?: string }> = [];
        if (folders.has(session)) {
          directories.push({ path: subagentsDir });
          try {
            for (const run of await readdir(join(subagentsDir, "workflows"), { withFileTypes: true })) {
              if (run.isDirectory()) directories.push({ path: join(subagentsDir, "workflows", run.name), workflowRunId: run.name });
            }
          } catch { /* No workflow directory on most sessions. */ }
        }
        for (const directory of directories) {
          for (const subagentFile of await listFilesAsync(directory.path, CLAUDE_SUBAGENT_FILE)) {
            const subagentPath = join(directory.path, subagentFile);
            try {
              const subagentStats = await stat(subagentPath);
              if (subagentStats.mtimeMs < cutoff) continue;
              activeSubagents.push({
                path: subagentPath,
                mtimeMs: subagentStats.mtimeMs,
                size: subagentStats.size,
                workflowRunId: directory.workflowRunId,
                id: subagentFile.slice("agent-".length, -".jsonl".length),
              });
            } catch {
              continue;
            }
          }
        }
        if (stats.mtimeMs < cutoff && activeSubagents.length === 0) continue;

        // Reading a Claude transcript head is comparatively expensive. Do it
        // only after the parent or a child has passed the activity window.
        const parentMeta = await readClaudeMetadataAsync({ path, mtimeMs: stats.mtimeMs, size: stats.size });
        const parentSessionId = parentMeta.sessionId ?? basename(path).replace(/\.jsonl$/u, "");
        const cwd = parentMeta.cwd ?? await fallbackCwdForPathAsync(path);
        if (stats.mtimeMs >= cutoff) {
          found.push({ path, mtimeMs: stats.mtimeMs, size: stats.size, cwd });
        }
        for (const subagent of activeSubagents) {
          found.push({
            path: subagent.path,
            mtimeMs: subagent.mtimeMs,
            size: subagent.size,
            parentSessionId,
            subagentId: subagent.id,
            workflowRunId: subagent.workflowRunId,
            cwd,
          });
        }
      } catch {
        continue;
      }
    }
  }

  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, discoveryLimit(scope));
}

export function resolveClaudeTranscriptPath(p: DiscoveredProcess): string | null {
  if (!p.cwd) return null;
  const dir = join(claudeProjectsRoot(), encodeProjectDir(p.cwd));
  if (!existsSync(dir)) return null;
  return pickMostRecentJsonl(dir);
}

function clip(text: string, max = MAX_SUMMARY_LEN): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1) + "…";
}

function summarizeBlocks(content: unknown, model?: unknown): string {
  if (typeof content === "string") return clip(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const blockObj = block as Record<string, unknown>;
    const blockType = blockObj.type;
    if (blockType === "text" && typeof blockObj.text === "string") {
      parts.push(blockObj.text);
    } else if (blockType === "thinking" && typeof blockObj.thinking === "string") {
      // Claude returns thinking blocks with an EMPTY `thinking` field whenever
      // the caller leaves `display` at its default of "omitted" — the default on
      // every current model — and private reasoning stays empty under "updates"
      // too, where only progress notes have text. `[thinking]` with nothing behind it promises reasoning we
      // cannot show, so the default is to drop the beat entirely; operators who
      // want to see that the agent stopped to think can set it back.
      // NB: this is Claude-specific. Kimi's source reads `part.think`, which
      // does carry text, and is deliberately not gated on this setting.
      const thinking = blockObj.thinking.trim();
      if (isProgressNote(typeof model === "string" ? model : undefined, thinking)) {
        // a note to the reader, not reasoning: it reads like any other message
        parts.push(thinking);
      } else if (thinking) {
        parts.push(`[thinking] ${blockObj.thinking}`);
      } else if (resolveTailThinkingMode() === "tag") {
        parts.push("[thinking]");
      }
    } else if (blockType === "tool_use") {
      const name = typeof blockObj.name === "string" ? blockObj.name : "tool";
      parts.push(formatToolCall(name, blockObj.input));
    } else if (blockType === "tool_result") {
      parts.push(formatToolResult(blockObj.content));
    } else if (blockType === "image") {
      parts.push("[image]");
    }
  }
  return clip(parts.join(" · "));
}

function pickTimestamp(obj: Record<string, unknown>): number | null {
  const candidates = [
    obj.timestamp,
    (obj.message as Record<string, unknown> | undefined)?.timestamp,
    (obj.snapshot as Record<string, unknown> | undefined)?.timestamp,
    obj.t,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return parsed;
    } else if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate < 1e12 ? candidate * 1000 : candidate;
    }
  }
  return null;
}

/** The text of a user turn, whole (summaries are clipped; classification needs the closes). */
function userText(blocks: unknown): string {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => (block && typeof block === "object" && (block as Record<string, unknown>).type === "text"
      ? String((block as Record<string, unknown>).text ?? "")
      : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** Claude Code's own markup in a user turn, split out by its adapter. */
function classifyUserTurn(obj: Record<string, unknown>, blocks: unknown): ClassifiedPrompt | undefined {
  const text = userText(blocks);
  if (!text.trim()) return undefined;
  return compactClassifiedPrompt(classifyClaudeCodePrompt(text, { meta: obj.isMeta === true }));
}

function classifyKind(rawType: string, blocks: unknown): TailEventKind {
  if (rawType === "user") {
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block && typeof block === "object") {
          const t = (block as Record<string, unknown>).type;
          if (t === "tool_result") return "tool-result";
        }
      }
    }
    return "user";
  }
  if (rawType === "assistant") {
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block && typeof block === "object") {
          const t = (block as Record<string, unknown>).type;
          if (t === "tool_use") return "tool";
        }
      }
    }
    return "assistant";
  }
  if (rawType === "tool_use") return "tool";
  if (rawType === "tool_result") return "tool-result";
  if (rawType === "system" || rawType === "permission-mode" || rawType === "file-history-snapshot") {
    return "system";
  }
  return "other";
}

function summaryForType(rawType: string, obj: Record<string, unknown>, blocks: unknown): string {
  if (rawType === "user" || rawType === "assistant") {
    return summarizeBlocks(blocks, (obj.message as Record<string, unknown> | undefined)?.model);
  }
  if (rawType === "permission-mode") {
    return `permission-mode → ${String(obj.permissionMode ?? "")}`;
  }
  if (rawType === "mode") {
    return `mode → ${String(obj.mode ?? "")}`;
  }
  if (rawType === "ai-title" && typeof obj.aiTitle === "string") {
    return clip(`ai-title: ${obj.aiTitle}`);
  }
  if (rawType === "pr-link") {
    const num = obj.prNumber != null ? `#${String(obj.prNumber)}` : "";
    const repo = typeof obj.prRepository === "string" ? obj.prRepository : "";
    return clip(`pr-link → ${[num, repo].filter(Boolean).join(" ") || String(obj.prUrl ?? "")}`);
  }
  if (rawType === "file-history-snapshot") {
    const snap = obj.snapshot as Record<string, unknown> | undefined;
    const tracked = snap && typeof snap === "object" ? snap.trackedFileBackups : undefined;
    const count = tracked && typeof tracked === "object" ? Object.keys(tracked as object).length : 0;
    return `file-history-snapshot · ${count} file(s)`;
  }
  if (rawType === "last-prompt") {
    const last = typeof obj.lastPrompt === "string" ? obj.lastPrompt : "";
    return clip(`last-prompt: ${last}`);
  }
  if (rawType === "system" && obj.subtype === "turn_duration") {
    return `turn duration · ${String(obj.durationMs ?? "?")} ms`;
  }
  if (rawType === "system" && obj.subtype === "away_summary") {
    return clip(`away summary · ${String(obj.summary ?? obj.text ?? obj.content ?? "")}`);
  }
  if (rawType === "system" && typeof obj.text === "string") {
    return clip(obj.text);
  }
  if (typeof obj.text === "string") return clip(obj.text);
  if (typeof obj.content === "string") return clip(obj.content);
  return clip(`[${rawType}]`);
}

function hashId(sessionId: string, offset: number): string {
  // Cheap stable id; full crypto isn't needed in-memory.
  return `${sessionId}:${offset}`;
}

function inferredSubagentTimestamp(ctx: TailContext): number | null {
  return ctx.transcript.subagentId && Number.isFinite(ctx.transcript.mtimeMs)
    ? ctx.transcript.mtimeMs + ctx.lineOffset
    : null;
}

/** A Claude event is numbered by its line, and an untimed child-agent record is timed by it too. */
function claudeEventAtLineOffset(event: TailEvent, lineOffset: number, ctx: TailContext): TailEvent {
  const id = hashId(event.sessionId, lineOffset);
  const ts = pickTimestamp(event.raw as Record<string, unknown>)
    ?? inferredSubagentTimestamp({ ...ctx, lineOffset })
    ?? event.ts;
  return id === event.id && ts === event.ts ? event : { ...event, id, ts };
}

function parseClaudeLine(line: string, ctx: TailContext): TailEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  // A transcript discovered from its header records alone has no cwd yet: take
  // the first one recorded, even from a record without a timestamp. Later
  // records follow each `cd`, so they never move it. The watcher and discovery
  // share this descriptor until the next refresh.
  if (!ctx.transcript.cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
    ctx.transcript.cwd = obj.cwd;
    ctx.transcript.project = basename(obj.cwd);
  }

  const rawType = typeof obj.type === "string" ? obj.type : "other";
  const message = obj.message as Record<string, unknown> | undefined;
  const blocks = message?.content ?? obj.content;
  const explicitSessionId = typeof obj.sessionId === "string"
    ? obj.sessionId
    : typeof obj.session_id === "string"
      ? obj.session_id
      : "";

  // Current child-agent journals carry timestamps. Older timestamp-less
  // variants use mtime only as a fallback; native timestamps always win.
  const ts = pickTimestamp(obj) ?? inferredSubagentTimestamp(ctx);
  if (ts === null) return null;
  const kind = classifyKind(rawType, blocks);
  const summary = summaryForType(rawType, obj, blocks)
    || `[${rawType}]`;
  const prompt = kind === "user" ? classifyUserTurn(obj, blocks) : undefined;

  const finalSessionId = explicitSessionId
    || ctx.transcript.sessionId
    || (typeof message?.id === "string" ? (message.id as string) : "")
    || basename(ctx.transcriptPath).replace(/\.jsonl$/, "");
  const cwd = ctx.transcript.cwd ?? ctx.process.cwd ?? "";
  const project = cwd ? basename(cwd) : ctx.transcript.project;

  return {
    id: hashId(finalSessionId, ctx.lineOffset),
    ts,
    source: SOURCE_NAME,
    sessionId: finalSessionId,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid,
    project,
    cwd,
    harness: ctx.process.harness,
    kind,
    summary,
    ...(prompt ? { prompt } : {}),
    raw: obj,
  };
}

export const ClaudeSource: TranscriptSource = {
  name: SOURCE_NAME,
  discoverProcesses(): Promise<DiscoveredProcess[]> {
    return discoverClaudeProcesses();
  },
  async discoverTranscripts(_processes: DiscoveredProcess[], scope: TailDiscoveryScope = "shallow"): Promise<DiscoveredTranscript[]> {
    const scans = await Promise.all(claudeProjectRoots().map(({ root }) => listRecentClaudeProjectTranscripts(root, scope)));
    const files = scans.flat()
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, discoveryLimit(scope));
    const out: DiscoveredTranscript[] = [];
    for (const file of files) out.push(await claudeTranscriptForFileAsync(file));
    return out;
  },
  parseLine(line: string, ctx: TailContext): TailEvent | null {
    return parseClaudeLine(line, ctx);
  },
  atLineOffset: claudeEventAtLineOffset,
  findTranscript: findClaudeTranscript,
};

function claudeTranscriptForFile(file: ClaudeTranscriptFile): DiscoveredTranscript {
  const meta = readClaudeMetadata(file);
  // A child agent's file.cwd is its parent's; it keeps that folder.
  return claudeTranscriptFromMetadata(file, meta, file.cwd ?? meta.cwd ?? fallbackCwdForPath(file.path));
}

async function claudeTranscriptForFileAsync(file: ClaudeTranscriptFile): Promise<DiscoveredTranscript> {
  const meta = await readClaudeMetadataAsync(file);
  return claudeTranscriptFromMetadata(file, meta, file.cwd ?? meta.cwd ?? await fallbackCwdForPathAsync(file.path));
}

function claudeTranscriptFromMetadata(
  file: ClaudeTranscriptFile,
  meta: TranscriptMetadata,
  cwd: string | null,
): DiscoveredTranscript {
  const sessionId = file.subagentId
    ?? meta.sessionId
    ?? basename(file.path).replace(/\.jsonl$/, "");
  return {
    source: SOURCE_NAME,
    transcriptPath: file.path,
    sessionId,
    parentSessionId: file.parentSessionId ?? null,
    subagentId: file.subagentId ?? null,
    workflowRunId: file.workflowRunId ?? null,
    title: meta.title ?? null,
    customTitle: meta.customTitle ?? null,
    agentName: meta.agentName ?? null,
    aiTitle: meta.aiTitle ?? null,
    cwd,
    project: hubLabelForPath(file.path) ?? (cwd ? basename(cwd) : projectDirNameForPath(file.path) ?? "(unknown)"),
    harness: "unattributed",
    lastEventAt: meta.lastEventAt,
    mtimeMs: file.mtimeMs,
    size: file.size,
  };
}

/**
 * One session's transcript regardless of its age: `<project>/<session>.jsonl`,
 * or a child worker's `<project>/<parent>/subagents/agent-<id>.jsonl` (its
 * session id is its agent id, so only the parent's folder can say where it is).
 */
export function findClaudeTranscript(sessionId: string): DiscoveredTranscript | null {
  const ref = sessionId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref)) return null;
  for (const { root } of claudeProjectRoots()) {
    const found = findClaudeTranscriptInRoot(root, ref);
    if (found) return found;
  }
  return null;
}

function findClaudeTranscriptInRoot(root: string, ref: string): DiscoveredTranscript | null {
  let projectDirs: string[];
  try {
    projectDirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const entry of projectDirs) {
    const path = join(root, entry, `${ref}.jsonl`);
    try {
      const stats = statSync(path);
      if (!stats.isFile()) continue;
      return claudeTranscriptForFile({ path, mtimeMs: stats.mtimeMs, size: stats.size });
    } catch {
      continue;
    }
  }
  return /^[a-zA-Z0-9]+$/u.test(ref) ? findClaudeSubagentTranscript(root, projectDirs, ref) : null;
}

/** A child worker's transcript, filed under its parent session; parent and cwd as discovery reads them. */
function findClaudeSubagentTranscript(root: string, projectDirs: string[], agentId: string): DiscoveredTranscript | null {
  for (const entry of projectDirs) {
    const projectDir = join(root, entry);
    let sessions: string[];
    try {
      sessions = readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const parent of sessions) {
      const path = join(projectDir, parent, "subagents", `agent-${agentId}.jsonl`);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      if (!stats.isFile()) continue;
      const parentPath = join(projectDir, `${parent}.jsonl`);
      let parentSessionId = parent;
      let cwd = fallbackCwdForPath(path);
      try {
        const parentStats = statSync(parentPath);
        const parentMeta = readClaudeMetadata({ path: parentPath, mtimeMs: parentStats.mtimeMs, size: parentStats.size });
        parentSessionId = parentMeta.sessionId ?? parent;
        cwd = parentMeta.cwd ?? fallbackCwdForPath(parentPath);
      } catch {
        // the parent's own transcript is gone; the folder still names it
      }
      return claudeTranscriptForFile({ path, mtimeMs: stats.mtimeMs, size: stats.size, parentSessionId, subagentId: agentId, cwd });
    }
  }
  return null;
}

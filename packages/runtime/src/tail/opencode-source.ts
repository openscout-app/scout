import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

import { discoveryDirectoryEntries } from "./discovery-directory.js";
import {
  buildParentChain,
  classifyAttribution,
  commandBasename,
  listProcesses,
  processResourceFields,
  readCwd,
  type RawProcess,
} from "./discover.js";
import {
  findOpenCodeStoreSession,
  isOpenCodeDbPath,
  listOpenCodeStoreSessions,
  opencodeDbPaths,
  opencodeDbWatchPath,
  readOpenCodeStoreFingerprint,
  readOpenCodeStoreTurns,
  type OpenCodeStoreSession,
  type OpenCodeStoreTurns,
  type OpenCodeV2Row,
} from "./opencode-store.js";
import { formatToolCall, formatToolResult } from "./tool-format.js";
import { resolveTailThinkingMode } from "../user-config.js";
import type {
  DiscoveredProcess,
  DiscoveredTranscript,
  TailContext,
  TailDiscoveryScope,
  TailEvent,
  TailEventKind,
  TranscriptSource,
  TranscriptStoreState,
} from "./types.js";

const SOURCE_NAME = "opencode";
const MAX_SUMMARY_LEN = 200;
const DEFAULT_HOT_DISCOVERY_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_SHALLOW_DISCOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEEP_DISCOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HOT_DISCOVERY_LIMIT = 32;
const DEFAULT_SHALLOW_DISCOVERY_LIMIT = 80;
const DEFAULT_DEEP_DISCOVERY_LIMIT = 80;
const DEFAULT_MESSAGES_PER_SESSION = 50;
/** SQLite reads are indexed by session, so a store-backed session replays a longer history. */
const DEFAULT_STORE_ROWS_PER_SESSION = 500;
const HEAD_READ_BYTES = 128 * 1024;

type TranscriptFileStat = { path: string; mtimeMs: number; size: number };
type JsonRecord = Record<string, unknown>;
type OpenCodeMessage = JsonRecord & {
  __filePath: string;
  __mtimeMs: number;
};
type OpenCodePart = JsonRecord & {
  __filePath: string;
  __mtimeMs: number;
};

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

function messagesPerSession(): number {
  return readPositiveIntEnv(["OPENSCOUT_TAIL_OPENCODE_MESSAGES_PER_SESSION"], DEFAULT_MESSAGES_PER_SESSION);
}

function storeRowsPerSession(): number {
  return readPositiveIntEnv(["OPENSCOUT_TAIL_OPENCODE_STORE_ROWS_PER_SESSION"], DEFAULT_STORE_ROWS_PER_SESSION);
}

function opencodeStorageRoots(): string[] {
  const explicit = process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT;
  if (explicit?.trim()) return [explicit.trim()];
  return [join(opencodeDataDir(), "storage")];
}

/** OpenCode's data directory holds the SQLite store next to the older JSON `storage/` tree. */
function opencodeDataDir(): string {
  const explicit = process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT?.trim();
  if (explicit) return dirname(explicit);
  return join(homedir(), ".local", "share", "opencode");
}

function isOpenCodeProcess(command: string): boolean {
  const base = commandBasename(command).toLowerCase();
  return base === "opencode" || /\bopencode\b/i.test(command);
}

export async function discoverOpenCodeProcesses(): Promise<DiscoveredProcess[]> {
  const all = await listProcesses();
  const byPid = new Map<number, RawProcess>();
  for (const proc of all) byPid.set(proc.pid, proc);

  const opencodes = all.filter((proc) => isOpenCodeProcess(proc.command));
  const out: DiscoveredProcess[] = [];
  await Promise.all(
    opencodes.map(async (proc) => {
      const cwd = await readCwd(proc.pid, proc.etime);
      const parentChain = buildParentChain(proc.pid, byPid);
      out.push({
        pid: proc.pid,
        ppid: proc.ppid,
        command: proc.command,
        etime: proc.etime,
        ...processResourceFields(proc),
        cwd,
        harness: classifyAttribution(parentChain),
        parentChain,
        source: SOURCE_NAME,
      });
    }),
  );
  out.sort((a, b) => a.pid - b.pid);
  return out;
}

function metadataRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function parseJsonRecord(text: string): JsonRecord | null {
  try {
    return metadataRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function readJsonFile(filePath: string): JsonRecord | null {
  try {
    return parseJsonRecord(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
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

function stringValue(record: JsonRecord | null | undefined, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function numberValue(record: JsonRecord | null | undefined, key: string): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nestedRecord(record: JsonRecord | null | undefined, key: string): JsonRecord | null {
  return metadataRecord(record?.[key]);
}

function messageTimestamp(message: JsonRecord): number | null {
  const time = nestedRecord(message, "time");
  return numberValue(time, "completed")
    ?? numberValue(time, "created")
    ?? numberValue(time, "updated");
}

function partTimestamp(part: JsonRecord): number | null {
  const time = nestedRecord(part, "time")
    ?? nestedRecord(nestedRecord(part, "state"), "time");
  return numberValue(time, "end")
    ?? numberValue(time, "start")
    ?? numberValue(time, "created");
}

function walkRecentSessionFiles(root: string, scope: TailDiscoveryScope): TranscriptFileStat[] {
  const cutoff = Date.now() - discoveryWindowMs(scope);
  const found: TranscriptFileStat[] = [];
  const stack = [join(root, "session")];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = discoveryDirectoryEntries(dir);
    for (const entry of entries) {
      const path = join(dir, entry);
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.endsWith(".json") || stats.mtimeMs < cutoff) continue;
      found.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
    }
  }
  return found;
}

function walkRecentMessageSessionFiles(root: string, scope: TailDiscoveryScope): TranscriptFileStat[] {
  const cutoff = Date.now() - discoveryWindowMs(scope);
  const messageRoot = join(root, "message");
  const sessionDirs = discoveryDirectoryEntries(messageRoot);

  const found = new Map<string, TranscriptFileStat>();
  for (const sessionId of sessionDirs) {
    const dir = join(messageRoot, sessionId);
    let messageDirectoryMtime = 0;
    try {
      const stats = statSync(dir);
      if (!stats.isDirectory()) continue;
      messageDirectoryMtime = stats.mtimeMs;
    } catch {
      continue;
    }
    const entries = discoveryDirectoryEntries(dir);

    let latestDependencyMtime = messageDirectoryMtime;
    let dependencySize = entries.length;
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const stats = statSync(join(dir, entry));
        if (!stats.isFile()) continue;
        latestDependencyMtime = Math.max(latestDependencyMtime, stats.mtimeMs);
        dependencySize += stats.size;

        const messageId = entry.replace(/\.json$/u, "");
        const partDir = join(root, "part", messageId);
        const partDirStats = statSync(partDir);
        if (!partDirStats.isDirectory()) continue;
        latestDependencyMtime = Math.max(latestDependencyMtime, partDirStats.mtimeMs);
        const partEntries = readdirSync(partDir);
        dependencySize += partEntries.length;
        for (const partEntry of partEntries) {
          if (!partEntry.endsWith(".json")) continue;
          try {
            const partStats = statSync(join(partDir, partEntry));
            if (!partStats.isFile()) continue;
            latestDependencyMtime = Math.max(latestDependencyMtime, partStats.mtimeMs);
            dependencySize += partStats.size;
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
    if (latestDependencyMtime < cutoff) continue;

    const sessionPath = join(root, "session", "global", `${sessionId}.json`);
    try {
      const sessionStats = statSync(sessionPath);
      if (!sessionStats.isFile()) continue;
      found.set(sessionPath, {
        path: sessionPath,
        mtimeMs: Math.max(sessionStats.mtimeMs, latestDependencyMtime),
        size: sessionStats.size + dependencySize,
      });
    } catch {
      continue;
    }
  }
  return [...found.values()];
}

function sessionIdFromPath(filePath: string): string {
  return basename(filePath).replace(/\.json$/u, "");
}

function storageRootFromSessionPath(filePath: string): string | null {
  const marker = `${sep}session${sep}`;
  const index = filePath.lastIndexOf(marker);
  if (index >= 0) return filePath.slice(0, index);
  return opencodeStorageRoots()[0] ?? null;
}

function storeTranscript(session: OpenCodeStoreSession): DiscoveredTranscript {
  return {
    source: SOURCE_NAME,
    // Every session shares this path; the session id is the watcher and
    // replay key (see sessionRegistryKey), and readStoreState fingerprints it.
    transcriptPath: session.dbPath,
    sessionId: session.id,
    parentSessionId: session.parentId,
    title: session.title,
    cwd: session.directory,
    project: session.directory ? basename(session.directory) : session.title ?? "OpenCode",
    harness: "unattributed",
    lastEventAt: session.timeUpdated || null,
    mtimeMs: session.timeUpdated,
    size: session.rows,
  };
}

let lastDiscoveryAvailability: "available" | "unavailable" = "available";

function discoverOpenCodeStoreTranscripts(scope: TailDiscoveryScope): {
  transcripts: DiscoveredTranscript[];
  unavailable: boolean;
} {
  const since = Date.now() - discoveryWindowMs(scope);
  const limit = discoveryLimit(scope);
  const transcripts: DiscoveredTranscript[] = [];
  let unavailable = false;
  for (const dbPath of opencodeDbPaths(opencodeDataDir())) {
    const sessions = listOpenCodeStoreSessions(dbPath, since, limit);
    if (sessions === null) {
      unavailable = true;
      continue;
    }
    for (const session of sessions) {
      transcripts.push(storeTranscript(session));
    }
  }
  return { transcripts, unavailable };
}

function discoverOpenCodeTranscripts(scope: TailDiscoveryScope): DiscoveredTranscript[] {
  return mergeOpenCodeTranscripts(scope, discoverOpenCodeStoreTranscripts(scope));
}

function mergeOpenCodeTranscripts(scope: TailDiscoveryScope, store: ReturnType<typeof discoverOpenCodeStoreTranscripts>): DiscoveredTranscript[] {
  lastDiscoveryAvailability = "available";
  // The SQLite store is current; the JSON tree is what older installs wrote.
  // A session migrated from JSON into SQLite is read from SQLite.
  const bySession = new Map<string, DiscoveredTranscript>();
  try {
    if (store.unavailable) lastDiscoveryAvailability = "unavailable";
    for (const transcript of store.transcripts) {
      const existing = bySession.get(transcript.sessionId!);
      if (!existing || transcript.mtimeMs > existing.mtimeMs) bySession.set(transcript.sessionId!, transcript);
    }
    // Avoid falling back to stale JSON copies of migrated sessions while a
    // SQLite store is transiently unavailable; existing watchers are retained.
    if (!store.unavailable) {
      for (const transcript of discoverOpenCodeJsonTranscripts(scope)) {
        if (transcript.sessionId && bySession.has(transcript.sessionId)) continue;
        bySession.set(transcript.sessionId ?? transcript.transcriptPath, transcript);
      }
    }
  } catch (error) {
    lastDiscoveryAvailability = "unavailable";
    throw error;
  }
  return [...bySession.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, discoveryLimit(scope));
}

function discoverOpenCodeJsonTranscripts(scope: TailDiscoveryScope): DiscoveredTranscript[] {
  const byPath = new Map<string, TranscriptFileStat>();
  for (const root of opencodeStorageRoots()) {
    for (const file of [
      ...walkRecentSessionFiles(root, scope),
      ...walkRecentMessageSessionFiles(root, scope),
    ]) {
      const existing = byPath.get(file.path);
      if (!existing) {
        byPath.set(file.path, file);
      } else {
        byPath.set(file.path, {
          path: file.path,
          mtimeMs: Math.max(existing.mtimeMs, file.mtimeMs),
          size: Math.max(existing.size, file.size),
        });
      }
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, discoveryLimit(scope))
    .map((file) => {
      const session = readJsonFile(file.path) ?? parseJsonRecord(readFileHead(file.path));
      const sessionId = stringValue(session, "id") ?? sessionIdFromPath(file.path);
      const cwd = stringValue(session, "directory");
      const title = stringValue(session, "title");
      return {
        source: SOURCE_NAME,
        transcriptPath: file.path,
        sessionId,
        cwd,
        project: cwd ? basename(cwd) : title ?? "OpenCode",
        harness: "unattributed",
        mtimeMs: file.mtimeMs,
        size: file.size,
      };
    });
}

function readOpenCodeMessages(root: string, sessionId: string): OpenCodeMessage[] {
  const dir = join(root, "message", sessionId);
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const messages: OpenCodeMessage[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const path = join(dir, entry);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    const record = readJsonFile(path);
    if (!record) continue;
    messages.push({ ...record, __filePath: path, __mtimeMs: stats.mtimeMs });
  }
  return messages
    .sort((a, b) => (messageTimestamp(a) ?? a.__mtimeMs) - (messageTimestamp(b) ?? b.__mtimeMs))
    .slice(-messagesPerSession());
}

function readOpenCodeParts(root: string, messageId: string): OpenCodePart[] {
  const dir = join(root, "part", messageId);
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const parts: OpenCodePart[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const path = join(dir, entry);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    const record = readJsonFile(path);
    if (!record) continue;
    parts.push({ ...record, __filePath: path, __mtimeMs: stats.mtimeMs });
  }
  return parts.sort((a, b) => (partTimestamp(a) ?? a.__mtimeMs) - (partTimestamp(b) ?? b.__mtimeMs));
}

function clip(text: string, max = MAX_SUMMARY_LEN): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function modelId(message: JsonRecord): string | null {
  return stringValue(message, "modelID") ?? stringValue(nestedRecord(message, "model"), "modelID");
}

function summarizeToolPart(part: JsonRecord): string {
  const state = nestedRecord(part, "state");
  const metadata = nestedRecord(state, "metadata");
  const tool = stringValue(part, "tool") ?? "tool";
  const status = stringValue(state, "status");
  const title = stringValue(state, "title")
    ?? stringValue(metadata, "description")
    ?? stringValue(metadata, "preview");
  return clip(`${tool}${status ? ` ${status}` : ""}${title ? ` · ${title}` : ""}`, 80);
}

function summarizeOpenCodeMessage(message: JsonRecord, parts: JsonRecord[]): string {
  const textParts = parts
    .filter((part) => stringValue(part, "type") === "text")
    .map((part) => stringValue(part, "text"))
    .filter((text): text is string => Boolean(text));
  if (textParts.length > 0) return clip(textParts.join(" "));

  const summary = nestedRecord(message, "summary");
  const title = stringValue(summary, "title");
  if (title) return clip(title);

  const toolParts = parts.filter((part) => stringValue(part, "type") === "tool");
  if (toolParts.length > 0) {
    return clip(toolParts.slice(-3).map(summarizeToolPart).join(" · "));
  }

  const role = stringValue(message, "role") ?? "message";
  const model = modelId(message);
  const finish = stringValue(message, "finish");
  return clip(`${role}${model ? ` · ${model}` : ""}${finish ? ` · ${finish}` : ""}`);
}

function eventKindForRole(role: string | null): TailEventKind {
  if (role === "user") return "user";
  if (role === "assistant") return "assistant";
  return "system";
}

function openCodeEventFromMessage(
  message: OpenCodeMessage,
  parts: OpenCodePart[],
  ctx: TailContext,
  fallbackCwd: string,
  index: number,
): TailEvent {
  const messageId = stringValue(message, "id") ?? basename(message.__filePath).replace(/\.json$/u, "");
  const sessionId = stringValue(message, "sessionID") ?? ctx.transcript.sessionId ?? sessionIdFromPath(ctx.transcriptPath);
  const pathRecord = nestedRecord(message, "path");
  const cwd = stringValue(pathRecord, "cwd") ?? fallbackCwd;
  const role = stringValue(message, "role");
  const ts = messageTimestamp(message) ?? message.__mtimeMs;

  return {
    id: `${SOURCE_NAME}:${sessionId}:${messageId}:${ts || index}`,
    ts: ts || Date.now(),
    source: SOURCE_NAME,
    sessionId,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid || null,
    project: cwd ? basename(cwd) : ctx.transcript.project,
    cwd,
    harness: ctx.process.harness,
    kind: eventKindForRole(role),
    summary: summarizeOpenCodeMessage(message, parts),
    raw: {
      message,
      parts,
    },
  };
}

function parseOpenCodeSession(text: string, ctx: TailContext): TailEvent[] {
  const session = parseJsonRecord(text);
  if (!session) return [];

  const root = storageRootFromSessionPath(ctx.transcriptPath);
  const sessionId = stringValue(session, "id") ?? ctx.transcript.sessionId ?? sessionIdFromPath(ctx.transcriptPath);
  const fallbackCwd = stringValue(session, "directory") ?? ctx.transcript.cwd ?? ctx.process.cwd ?? "";
  if (root) {
    const messages = readOpenCodeMessages(root, sessionId);
    if (messages.length > 0) {
      return messages.map((message, index) => {
        const messageId = stringValue(message, "id") ?? basename(message.__filePath).replace(/\.json$/u, "");
        return openCodeEventFromMessage(
          message,
          readOpenCodeParts(root, messageId),
          ctx,
          fallbackCwd,
          index,
        );
      });
    }
  }

  const updated = numberValue(nestedRecord(session, "time"), "updated")
    ?? numberValue(nestedRecord(session, "time"), "created")
    ?? Date.now();
  const title = stringValue(session, "title") ?? "session updated";
  return [{
    id: `${SOURCE_NAME}:${sessionId}:session:${updated}`,
    ts: updated,
    source: SOURCE_NAME,
    sessionId,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid || null,
    project: fallbackCwd ? basename(fallbackCwd) : ctx.transcript.project,
    cwd: fallbackCwd,
    harness: ctx.process.harness,
    kind: "system",
    summary: clip(title),
    raw: session,
  }];
}

// ---------------------------------------------------------------------------
// SQLite store (OpenCode 2 `session_message`, OpenCode 1.x `message` + `part`)
// ---------------------------------------------------------------------------

type StoreEventInput = {
  id: string;
  ts: number;
  kind: TailEventKind;
  summary: string;
  raw: unknown;
  model?: string | null;
};

function storeEvent(ctx: TailContext, sessionId: string, cwd: string, input: StoreEventInput): TailEvent {
  return {
    id: input.id,
    ts: input.ts || Date.now(),
    source: SOURCE_NAME,
    sessionId,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid || null,
    project: cwd ? basename(cwd) : ctx.transcript.project,
    cwd,
    harness: ctx.process.harness,
    kind: input.kind,
    summary: input.summary,
    ...(input.model ? { model: input.model } : {}),
    raw: input.raw,
  };
}

function thinkingSummary(text: string | null): string | null {
  const trimmed = text?.trim();
  if (trimmed) return clip(`[thinking] ${trimmed}`);
  if (resolveTailThinkingMode() === "tag") return "[thinking]";
  return null;
}

function toolResultContent(state: JsonRecord | null): unknown {
  const content = state?.content;
  if (Array.isArray(content) && content.length > 0) return content;
  const metadata = nestedRecord(state, "metadata");
  return stringValue(metadata, "output") ?? "";
}

/**
 * One OpenCode 2 turn row to tail events. Assistant rows carry an ordered
 * `content` list of text, reasoning and tool items. The tail keeps the first
 * copy of each event id, so an item is emitted only once it is final: text and
 * reasoning once completed, a tool call once it runs, its result once it ends.
 */
function eventsFromV2Row(row: OpenCodeV2Row, ctx: TailContext, sessionId: string, cwd: string): TailEvent[] {
  const data = row.data;
  if (!data) return [];
  const base = `${SOURCE_NAME}:${sessionId}:${row.id}`;
  const ts = numberValue(nestedRecord(data, "time"), "created") ?? row.timeCreated;

  switch (row.type) {
    case "user": {
      const text = stringValue(data, "text");
      const files = Array.isArray(data.files) ? data.files.length : 0;
      const summary = text ? clip(text) : files > 0 ? `[${files} file${files === 1 ? "" : "s"}]` : null;
      if (!summary) return [];
      return [storeEvent(ctx, sessionId, cwd, {
        id: base,
        ts,
        kind: "user",
        summary,
        raw: { message_id: row.id, type: row.type, text: text ?? "", files },
      })];
    }
    case "system":
    case "synthetic": {
      const text = stringValue(data, "text") ?? stringValue(data, "description");
      if (!text) return [];
      return [storeEvent(ctx, sessionId, cwd, {
        id: base,
        ts,
        kind: "system",
        summary: clip(text),
        raw: { message_id: row.id, type: row.type, text },
      })];
    }
    case "compaction": {
      const status = stringValue(data, "status");
      return [storeEvent(ctx, sessionId, cwd, {
        id: `${base}:${status ?? "compaction"}`,
        ts,
        kind: "system",
        summary: clip(`compaction${status ? ` ${status}` : ""}`),
        raw: { message_id: row.id, type: row.type, status },
      })];
    }
    case "assistant":
      return eventsFromV2Assistant(row, data, ctx, sessionId, cwd);
    default:
      // `idle` and other lifecycle markers carry no transcript content.
      return [];
  }
}

function eventsFromV2Assistant(
  row: OpenCodeV2Row,
  data: JsonRecord,
  ctx: TailContext,
  sessionId: string,
  cwd: string,
): TailEvent[] {
  const base = `${SOURCE_NAME}:${sessionId}:${row.id}`;
  const messageTime = nestedRecord(data, "time");
  const messageDone = numberValue(messageTime, "completed") != null
    || Boolean(stringValue(data, "finish"))
    || Boolean(nestedRecord(data, "error"));
  const model = stringValue(nestedRecord(data, "model"), "id");
  const fallbackTs = numberValue(messageTime, "created") ?? row.timeCreated;
  const content = Array.isArray(data.content) ? data.content : [];
  const events: TailEvent[] = [];

  for (const [index, rawItem] of content.entries()) {
    const item = metadataRecord(rawItem);
    if (!item) continue;
    const type = stringValue(item, "type");
    const itemId = stringValue(item, "id") ?? `item-${index}`;
    const time = nestedRecord(item, "time");
    const completedAt = numberValue(time, "completed");
    const itemTs = completedAt ?? numberValue(time, "created") ?? fallbackTs;
    const final = completedAt != null || messageDone;

    if (type === "text") {
      const text = stringValue(item, "text");
      if (!text || !final) continue;
      events.push(storeEvent(ctx, sessionId, cwd, {
        id: `${base}:${itemId}`,
        ts: itemTs,
        kind: "assistant",
        summary: clip(text),
        model,
        raw: { message_id: row.id, item_id: itemId, type: "text", text },
      }));
      continue;
    }

    if (type === "reasoning") {
      if (!final) continue;
      const summary = thinkingSummary(stringValue(item, "text"));
      if (!summary) continue;
      events.push(storeEvent(ctx, sessionId, cwd, {
        id: `${base}:${itemId}:thinking`,
        ts: itemTs,
        kind: "system",
        summary,
        model,
        raw: { message_id: row.id, item_id: itemId, type: "reasoning", text: stringValue(item, "text") ?? "" },
      }));
      continue;
    }

    if (type === "tool") {
      const name = stringValue(item, "name") ?? "tool";
      const state = nestedRecord(item, "state");
      const status = stringValue(state, "status");
      const input = state?.input;
      const ended = status === "completed" || status === "error";
      const started = ended || status === "running" || numberValue(time, "ran") != null || messageDone;
      if (!started) continue;
      const callSummary = clip(formatToolCall(name, input));
      events.push(storeEvent(ctx, sessionId, cwd, {
        id: `${base}:${itemId}:call`,
        ts: numberValue(time, "created") ?? fallbackTs,
        kind: "tool",
        summary: callSummary,
        model,
        raw: { message_id: row.id, tool_name: name, tool_use_id: itemId, input },
      }));
      if (!ended) continue;
      const error = nestedRecord(state, "error");
      const errorMessage = stringValue(error, "message");
      const output = status === "error" && errorMessage ? errorMessage : toolResultContent(state);
      events.push(storeEvent(ctx, sessionId, cwd, {
        id: `${base}:${itemId}:result`,
        ts: itemTs,
        kind: "tool-result",
        summary: clip(formatToolResult(output, callSummary)),
        model,
        raw: {
          message_id: row.id,
          tool_name: name,
          tool_use_id: itemId,
          status,
          output,
          ...(errorMessage ? { error: errorMessage } : {}),
        },
      }));
    }
  }

  const error = nestedRecord(data, "error");
  const errorMessage = stringValue(error, "message");
  if (errorMessage) {
    events.push(storeEvent(ctx, sessionId, cwd, {
      id: `${base}:error`,
      ts: numberValue(messageTime, "completed") ?? fallbackTs,
      kind: "system",
      summary: clip(`error: ${errorMessage}`),
      model,
      raw: { message_id: row.id, type: "error", error_type: stringValue(error, "type"), message: errorMessage },
    }));
  }
  return events;
}

function parseOpenCodeStoreSession(ctx: TailContext): TailEvent[] | null {
  const sessionId = ctx.transcript.sessionId?.trim();
  if (!sessionId) return [];
  const dbPath = ctx.transcriptPath;
  return eventsFromStore(ctx, sessionId, readOpenCodeStoreTurns(dbPath, sessionId, storeRowsPerSession()));
}

function eventsFromStore(ctx: TailContext, sessionId: string, turns: OpenCodeStoreTurns | null): TailEvent[] | null {
  const dbPath = ctx.transcriptPath;
  const cwd = ctx.transcript.cwd ?? ctx.process.cwd ?? "";
  if (turns === null) return null;
  if (turns.schema === "missing") return [];
  if (turns.schema === "v2") {
    return turns.rows.flatMap((row) => eventsFromV2Row(row, ctx, sessionId, cwd));
  }

  // OpenCode 1.x SQLite rows hold the same message and part records that the
  // JSON tree held, without their ids; map them with the JSON reader.
  return turns.messages.map((message, index) => {
    const record: OpenCodeMessage = {
      ...message.data,
      id: message.id,
      sessionID: sessionId,
      __filePath: dbPath,
      __mtimeMs: message.timeUpdated,
    };
    const parts: OpenCodePart[] = message.parts.map((part) => ({
      ...part.data,
      id: part.id,
      messageID: message.id,
      __filePath: dbPath,
      __mtimeMs: part.timeUpdated,
    }));
    return openCodeEventFromMessage(record, parts, ctx, cwd, index);
  });
}

function parseOpenCodeTranscript(text: string, ctx: TailContext): TailEvent[] | null {
  if (isOpenCodeDbPath(ctx.transcriptPath)) return parseOpenCodeStoreSession(ctx);
  return parseOpenCodeSession(text, ctx);
}

function findOpenCodeJsonTranscript(sessionId: string): DiscoveredTranscript | null {
  if (!/^[\w-]+$/u.test(sessionId)) return null;
  for (const root of opencodeStorageRoots()) {
    const sessionRoot = join(root, "session");
    for (const project of discoveryDirectoryEntries(sessionRoot)) {
      const path = join(sessionRoot, project, `${sessionId}.json`);
      if (!existsSync(path)) continue;
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      if (!stats.isFile()) continue;
      const session = readJsonFile(path);
      const cwd = stringValue(session, "directory");
      const title = stringValue(session, "title");
      return {
        source: SOURCE_NAME,
        transcriptPath: path,
        sessionId: stringValue(session, "id") ?? sessionId,
        cwd,
        project: cwd ? basename(cwd) : title ?? "OpenCode",
        harness: "unattributed",
        mtimeMs: stats.mtimeMs,
        size: stats.size,
      };
    }
  }
  return null;
}

function findOpenCodeTranscript(sessionRef: string): DiscoveredTranscript | null {
  const sessionId = sessionRef.trim();
  if (!sessionId) return null;
  try {
    for (const dbPath of opencodeDbPaths(opencodeDataDir())) {
      const session = findOpenCodeStoreSession(dbPath, sessionId);
      if (session) return storeTranscript(session);
    }
  } catch {
    // Fall through to JSON lookup if the data directory is unreadable.
  }
  return findOpenCodeJsonTranscript(sessionId);
}

function readOpenCodeStoreState(transcript: DiscoveredTranscript): TranscriptStoreState | null | undefined {
  if (!isOpenCodeDbPath(transcript.transcriptPath)) return undefined;
  const sessionId = transcript.sessionId?.trim();
  if (!sessionId) return null;
  const fingerprint = readOpenCodeStoreFingerprint(transcript.transcriptPath, sessionId);
  if (!fingerprint) return null;
  return {
    size: fingerprint.rows,
    mtimeMs: fingerprint.updatedAt,
    watchPath: opencodeDbWatchPath(transcript.transcriptPath),
  };
}

export const OpenCodeSource: TranscriptSource = {
  name: SOURCE_NAME,
  discoveryAvailability(): "available" | "unavailable" {
    return lastDiscoveryAvailability;
  },
  discoverProcesses(): Promise<DiscoveredProcess[]> {
    return discoverOpenCodeProcesses();
  },
  discoverTranscripts(_processes: DiscoveredProcess[], scope: TailDiscoveryScope = "shallow"): DiscoveredTranscript[] {
    return discoverOpenCodeTranscripts(scope);
  },
  parseLine(line: string, ctx: TailContext): TailEvent | null {
    return parseOpenCodeTranscript(line, ctx)?.[0] ?? null;
  },
  parseFile(text: string, ctx: TailContext): TailEvent[] | null {
    return parseOpenCodeTranscript(text, ctx);
  },
  findTranscript: findOpenCodeTranscript,
  readStoreState: readOpenCodeStoreState,
};

// Broker discovery and watcher/replay reads must not run synchronous SQLite
// on the request loop. The plain source remains available for sync adapters.
export const OpenCodeTailSource: TranscriptSource = {
  ...OpenCodeSource,
  async discoverTranscripts(_processes, scope = "shallow") {
    const transcripts: DiscoveredTranscript[] = [];
    let unavailable = false;
    const since = Date.now() - discoveryWindowMs(scope);
    for (const path of opencodeDbPaths(opencodeDataDir())) {
      const { queryStore } = await import("./opencode-worker.js");
      const sessions = await queryStore({ kind: "list", path, since, limit: discoveryLimit(scope) });
      if (sessions === null) unavailable = true;
      else transcripts.push(...sessions.map(storeTranscript));
    }
    return mergeOpenCodeTranscripts(scope, { transcripts, unavailable });
  },
  async readStoreState(transcript) {
    const path = transcript.transcriptPath;
    if (!isOpenCodeDbPath(path)) return undefined;
    const id = transcript.sessionId?.trim();
    if (!id) return null;
    const { queryStore } = await import("./opencode-worker.js");
    const state = await queryStore({ kind: "state", path, id });
    return state && { size: state.rows, mtimeMs: state.updatedAt, watchPath: opencodeDbWatchPath(path) };
  },
  async parseStore(ctx) {
    const id = ctx.transcript.sessionId?.trim();
    if (!id) return [];
    const { queryStore } = await import("./opencode-worker.js");
    const turns = await queryStore({ kind: "turns", path: ctx.transcriptPath, id, limit: storeRowsPerSession() });
    return eventsFromStore(ctx, id, turns);
  },
};

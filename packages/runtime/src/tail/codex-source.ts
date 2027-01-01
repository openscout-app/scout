import { createHash } from "node:crypto";
import { readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { projectCodexAssistantText } from "@openscout/agent-sessions/adapters/codex/host-metadata";
import { isCodexGuardianReview } from "@openscout/agent-sessions/adapters/codex/topology";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import { classifyCodexPrompt } from "@openscout/agent-sessions/adapters/codex/prompt-markup";
import { CodexRealtime, decodeRealtimeItem, codexTaskCompleteError, compactClassifiedPrompt, type ClassifiedPrompt } from "@openscout/agent-sessions";

import { CODEX_BACKGROUND_HOMES, resolveOpenScoutSupportPaths } from "../support-paths.js";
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
  resolveTailDiscoveryCutoffMs,
  resolveTailDiscoveryLimit,
  TAIL_METADATA_CACHE_LIMIT,
  TAIL_TOOL_CALL_STATE_LIMIT,
} from "./lifecycle-policy.js";
import { formatToolCall, formatToolResult, parseMaybeJson } from "./tool-format.js";
import {
  readHeadBytes,
  visitAppendedLines,
  visitHeadLines,
  walkRecentFiles,
  type FollowPoint,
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

const SOURCE_NAME = "codex";
const MAX_SUMMARY_LEN = 200;
const TOOL_CALL_STATE_KEY = "codexToolCallsById";
const TOOL_CALL_STATE_LIMIT = TAIL_TOOL_CALL_STATE_LIMIT;
const HEAD_READ_BYTES = 512 * 1024;
const METADATA_CACHE_LIMIT = TAIL_METADATA_CACHE_LIMIT;

type ShellWrite = { path: string; suffix?: true; append: boolean; bytes: number; sha256: string };
type ShellCompletion = { type?: string; item?: {
  type?: string; status?: string; exit_code?: number; command?: unknown; cwd?: unknown;
} };
const shellSourceFile = /\.(?:[cm]?[jt]sx?|sh|swift|mm?|[ch](?:pp|xx)?|cc|go|rs|py|css|html|kt|java|rb|vue|svelte)$/;

// Preserve evidence beyond the raw string cap without forwarding a script,
// file contents, stdout or environment. Only a quoted delimiter gives us
// literal bytes. An unresolved cd supplies a suffix, never a directory guess.
export function literalShellWrites(event: TailEvent): ShellWrite[] {
  const p = (event.raw as { payload?: ShellCompletion } | undefined)?.payload;
  const item = p?.item;
  if (p?.type !== "item_completed" || item?.type !== "CommandExecution" ||
      item.status !== "completed" || item.exit_code !== 0 || typeof item.cwd !== "string" ||
      typeof event.cwd !== "string" || !isAbsolute(event.cwd)) return [];
  const argv = item.command;
  const text = Array.isArray(argv) && argv.length === 3 && typeof argv[0] === "string" &&
    /(?:^|\/)(?:sh|bash|zsh)$/.test(argv[0]) && typeof argv[1] === "string" && /^-[a-z]*c$/.test(argv[1])
    ? argv[2] : argv;
  if (typeof text !== "string" || text.length > 40_000 || !text.includes("<<") || !text.includes("cat")) return [];
  let cwd: string | undefined;
  try { cwd = item.cwd.startsWith("file:") ? fileURLToPath(item.cwd) : item.cwd; } catch { return []; }
  if (!isAbsolute(cwd)) return [];

  const writes: ShellWrite[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && writes.length < 8; i++) {
    const line = lines[i]!;
    // Ignore the contents of *all* here-documents, even on other verbs.
    // Stop at unsupported syntax instead of parsing a partial body as shell.
    let step = line;
    let body: string | undefined;
    if (line.includes("<<")) {
      const delimiter = /<<\s*(['"]?)(\w+)\1(?=\s|$)/u.exec(line);
      if (!delimiter || line.indexOf("<<") !== line.lastIndexOf("<<")) break;
      const end = lines.indexOf(delimiter[2]!, i + 1);
      if (end < 0) break;
      if (delimiter[1] && end > i + 1) body = lines.slice(i + 1, end).join("\n") + "\n";
      i = end;
      step = line.replace(delimiter[0], " ");
    }
    // No shell evaluation. Only literal cd arguments preserve a known base.
    const parts = step.split(/&&|;/u);
    for (const part of parts) {
      if (!/^\s*(?:cd|pushd|popd|source|\.)(?:\s|$)/u.test(part)) continue;
      const to = /^\s*cd\s+(?:--\s+)?(['"]?)([\w@.+/-]+)\1\s*$/u.exec(part)?.[2];
      cwd = to && (cwd || isAbsolute(to)) ? resolve(cwd ?? "/", to) : undefined;
    }
    if (!body) continue;
    const redirect = /^\s*(?:\/bin\/)?cat\s*(>>?)\s*(['"]?)([\w@.+/-]+)\2\s*$/u.exec(parts.at(-1)!);
    if (!redirect) continue;
    const token = redirect[3]!;
    if (token.split("/").includes("..")) continue;
    const suffix = !cwd && !isAbsolute(token);
    const path = suffix ? token.replace(/^\.\//, "") : relative(event.cwd, resolve(cwd ?? "/", token));
    if (!path || path.length > 256 || !shellSourceFile.test(path) || !/^[\w@.+/-]+$/.test(path) ||
        path.split("/").some(s => !s || s.startsWith(".") || /^(?:credentials?|secrets?|tokens?|passwords?|private[-_]?key)(?:[.-]|$)/i.test(s)) ||
        redactSecrets(path) !== path || redactSecrets(body) !== body) continue;
    writes.push({ path, ...(suffix ? { suffix: true as const } : {}), append: redirect[1] === ">>",
      bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") });
  }
  return writes;
}

type TranscriptMetadata = { cwd: string | null; sessionId: string | null; parentSessionId?: string | null; agentNickname?: string | null };

type CachedMetadata = TranscriptFileStat & {
  metadata: TranscriptMetadata | null;
  /** The rollout's first bytes, once its header has said everything it will. */
  settledHead: Buffer | null;
};

// Cache excluded rollouts too, so repeated scans do not reread their headers.
const metadataCache = new Map<string, CachedMetadata>();

function rememberMetadata(
  file: TranscriptFileStat,
  metadata: TranscriptMetadata | null,
  settledHead: Buffer | null,
): TranscriptMetadata | null {
  metadataCache.delete(file.path);
  metadataCache.set(file.path, { ...file, metadata, settledHead });
  while (metadataCache.size > METADATA_CACHE_LIMIT) {
    const oldest = metadataCache.keys().next().value;
    if (!oldest) break;
    metadataCache.delete(oldest);
  }
  return metadata;
}

function discoveryCutoffMs(scope: TailDiscoveryScope): number {
  return resolveTailDiscoveryCutoffMs(scope);
}

function discoveryLimit(scope: TailDiscoveryScope): number {
  return resolveTailDiscoveryLimit(scope);
}

/**
 * Every store Codex writes rollouts to on this machine. Scout runs background
 * Codex work under its own home (`codexHomeForEndpoint` in local-agents.ts),
 * so a reader that only knows ~/.codex never sees a background task at all:
 * not live, not in discovery, not in a finished task's history.
 */
export function codexSessionRoots(): string[] {
  const explicit = process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT;
  if (explicit?.trim()) return [explicit.trim()];
  const codexHome = process.env.CODEX_HOME?.trim();
  const roots = [
    join(homedir(), ".codex", "sessions"),
    join(homedir(), ".openai-codex", "sessions"),
    ...(codexHome ? [join(resolve(codexHome), "sessions")] : []),
    ...CODEX_BACKGROUND_HOMES.map((home) => join(resolveOpenScoutSupportPaths().runtimeDirectory, home, "sessions")),
  ];
  return [...new Set(roots)];
}

function isCodexAppServerProcess(command: string): boolean {
  const base = commandBasename(command);
  return base === "codex" && /\bapp-server\b/.test(command);
}

export async function discoverCodexProcesses(): Promise<DiscoveredProcess[]> {
  const all = await listProcesses();
  const byPid = new Map<number, RawProcess>();
  for (const proc of all) byPid.set(proc.pid, proc);

  const codexes = all.filter((proc) => isCodexAppServerProcess(proc.command));
  const out: DiscoveredProcess[] = [];
  await Promise.all(
    codexes.map(async (proc) => {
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

function metadataRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readCodexMetadata(file: TranscriptFileStat): TranscriptMetadata | null {
  const cached = metadataCache.get(file.path);
  if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
    return cached.metadata;
  }

  const head = readHeadBytes(file.path);
  // A rollout only gains lines. Its header is done once it names a thread and
  // folder, so a grown rollout needs only a look that it is still that one.
  if (cached?.settledHead && file.size >= cached.size && head?.equals(cached.settledHead)) {
    return rememberMetadata(file, cached.metadata, cached.settledHead);
  }

  let cwd: string | null = null;
  let sessionId: string | null = null;
  let parentSessionId: string | null = null;
  let agentNickname: string | null = null;
  let excluded = false;
  let settled = false;
  visitHeadLines(file.path, HEAD_READ_BYTES, (line) => {
    const record = parseJsonRecord(line.trim());
    const payload = metadataRecord(record?.payload);
    if (!record || !payload) return false;
    if (record.type !== "session_meta" && record.type !== "turn_context") return false;
    cwd ??= typeof payload.cwd === "string" && payload.cwd.trim()
      ? payload.cwd
      : null;
    sessionId ??= typeof payload.id === "string" && payload.id.trim()
      ? payload.id
      : null;
    if (record.type === "session_meta") {
      if (isCodexGuardianReview(payload)) {
        excluded = true;
        settled = true;
        return true;
      }
      const source = metadataRecord(payload.source);
      const spawn = metadataRecord(metadataRecord(source?.sub_agent)?.thread_spawn);
      const parent = payload.parent_thread_id ?? spawn?.parent_thread_id;
      parentSessionId = typeof parent === "string" && parent.trim() && parent.trim() !== sessionId ? parent.trim() : null;
      const nickname = payload.agent_nickname ?? spawn?.agent_nickname;
      agentNickname = parentSessionId && typeof nickname === "string" && nickname.trim() ? nickname.trim() : null;
    }
    settled = Boolean(cwd && sessionId);
    return settled;
  });
  return rememberMetadata(
    file,
    excluded ? null : { cwd, sessionId, parentSessionId, agentNickname },
    settled ? head : null,
  );
}

type CodexTitleIndex = { titles: Map<string, string | null>; resume: FollowPoint | null; size: number; mtimeMs: number };

/** One index per store. A lookup reads only the entries added since the last. */
const titleIndexes = new Map<string, CodexTitleIndex>();

/** The index is append-only: the last entry for an id wins. */
function readCodexTitleIndex(path: string): Map<string, string | null> {
  let index = titleIndexes.get(path);
  try {
    const stats = statSync(path);
    if (index && index.size === stats.size && index.mtimeMs === stats.mtimeMs) return index.titles;
    if (!index) {
      index = { titles: new Map(), resume: null, size: 0, mtimeMs: 0 };
      titleIndexes.set(path, index);
    }
    const { titles } = index;
    // Only growth is an append; the same size written again is a new index.
    const resume = stats.size > index.size ? index.resume : null;
    index.resume = visitAppendedLines(path, resume, () => titles.clear(), (line) => {
      const entry = parseJsonRecord(line);
      if (!entry) return false;
      if (typeof entry.id === "string") {
        titles.set(entry.id, typeof entry.thread_name === "string" ? entry.thread_name.trim() || null : null);
      }
      return true;
    });
    index.size = stats.size;
    index.mtimeMs = stats.mtimeMs;
    return titles;
  } catch {
    // Index absent or being replaced; transcripts still discoverable.
    titleIndexes.delete(path);
    return new Map();
  }
}

export function codexThreadTitle(home: string, sessionId: string): string | undefined {
  return readCodexTitleIndex(join(home, "session_index.jsonl")).get(sessionId) ?? undefined;
}

/** Titles from every store; a later store's entry for the same thread wins. */
function readCodexTitles(): { get(sessionId: string): string | null | undefined } {
  const indexes = codexSessionRoots()
    .map((root) => readCodexTitleIndex(join(dirname(root), "session_index.jsonl")))
    .reverse();
  return { get: (sessionId) => indexes.find((titles) => titles.has(sessionId))?.get(sessionId) };
}

function discoverCodexTranscripts(scope: TailDiscoveryScope, transcriptsOnly: boolean): DiscoveredTranscript[] {
  // Bounded transcript readers must not load the entire append-only title index.
  const titles = transcriptsOnly ? new Map<string, string | null>() : readCodexTitles();
  const cutoff = discoveryCutoffMs(scope);
  const byPath = new Map<string, TranscriptFileStat>();
  for (const root of codexSessionRoots()) {
    for (const file of walkRecentFiles(root, cutoff, (name) => name.endsWith(".jsonl"), { followLinks: !transcriptsOnly })) {
      const existing = byPath.get(file.path);
      if (!existing || file.mtimeMs > existing.mtimeMs) byPath.set(file.path, file);
    }
  }
  const limit = discoveryLimit(scope);
  const transcripts: DiscoveredTranscript[] = [];
  for (const file of [...byPath.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    const transcript = codexTranscriptForFile(file, titles);
    if (!transcript) continue;
    transcripts.push(transcript);
    if (transcripts.length >= limit) break;
  }
  return transcripts;
}

function codexTranscriptForFile(file: TranscriptFileStat, titles?: ReturnType<typeof readCodexTitles>): DiscoveredTranscript | null {
  const meta = readCodexMetadata(file);
  if (!meta) return null;
  const sessionId = meta.sessionId
    ?? sessionIdFromCodexPath(file.path);
  return {
    source: SOURCE_NAME,
    transcriptPath: file.path,
    sessionId,
    parentSessionId: meta.parentSessionId ?? null,
    subagentId: meta.parentSessionId ? sessionId : null,
    agentNickname: meta.agentNickname ?? null,
    title: (titles ?? readCodexTitles()).get(sessionId) ?? null,
    cwd: meta.cwd,
    project: meta.cwd ? basename(meta.cwd) : "(unknown)",
    harness: "unattributed",
    mtimeMs: file.mtimeMs,
    size: file.size,
  };
}

/** Rollouts end in the thread UUID. Thread ids passed `019…` in 2026, so match any UUID. */
function sessionIdFromCodexPath(filePath: string): string {
  const name = basename(filePath).replace(/\.jsonl$/, "");
  const match = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match?.[1] ?? name;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Codex files a rollout under `sessions/YYYY/MM/DD` (local date) and names its
 * threads with UUIDv7, whose first 48 bits are the creation time. Try that day
 * and its neighbours first so a lookup reads three folders, not every day.
 */
function codexDayFoldersForThread(threadId: string): string[] {
  const hex = threadId.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex) || hex[12] !== "7") return [];
  const createdAt = Number.parseInt(hex.slice(0, 12), 16);
  if (!Number.isFinite(createdAt)) return [];
  return [0, -DAY_MS, DAY_MS].map((offset) => {
    const day = new Date(createdAt + offset);
    return join(
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"),
      String(day.getDate()).padStart(2, "0"),
    );
  });
}

function rolloutInFolder(folder: string, threadId: string): string | null {
  let entries: string[];
  try {
    entries = readdirSync(folder);
  } catch {
    return null;
  }
  const suffix = `-${threadId}.jsonl`;
  const match = entries.find((entry) => entry.endsWith(suffix) || entry === `${threadId}.jsonl`);
  return match ? join(folder, match) : null;
}

/** Every folder under a root, by name only: no stat per rollout file. */
function findRolloutByName(root: string, threadId: string): string | null {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const found = rolloutInFolder(dir, threadId);
    if (found) return found;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(join(dir, entry.name));
    }
  }
  return null;
}

/** One thread's rollout across every Codex store, regardless of its age. */
export function findCodexTranscript(threadId: string): DiscoveredTranscript | null {
  const ref = threadId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref)) return null;
  const roots = codexSessionRoots();
  const hinted = codexDayFoldersForThread(ref);
  let path: string | null = null;
  for (const root of roots) {
    for (const folder of hinted) {
      path = rolloutInFolder(join(root, folder), ref);
      if (path) break;
    }
    if (path) break;
  }
  for (const root of path ? [] : roots) {
    path = findRolloutByName(root, ref);
    if (path) break;
  }
  if (!path) return null;
  try {
    const stats = statSync(path);
    return codexTranscriptForFile({ path, mtimeMs: stats.mtimeMs, size: stats.size });
  } catch {
    return null;
  }
}

function clip(text: string, max = MAX_SUMMARY_LEN): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function stringifyValue(value: unknown, max = MAX_SUMMARY_LEN): string {
  if (typeof value === "string") return clip(value, max);
  if (value == null) return "";
  try {
    return clip(JSON.stringify(value), max);
  } catch {
    return clip(String(value), max);
  }
}

type RememberedToolCall = { summary: string; lineOffset: number };

function toolCallSummaries(ctx: TailContext): Map<string, RememberedToolCall> | null {
  if (!ctx.state) return null;
  const existing = ctx.state[TOOL_CALL_STATE_KEY];
  if (existing instanceof Map) return existing as Map<string, RememberedToolCall>;
  const next = new Map<string, RememberedToolCall>();
  ctx.state[TOOL_CALL_STATE_KEY] = next;
  return next;
}

function rememberToolCall(ctx: TailContext, payload: Record<string, unknown>, summary: string): void {
  const callId = typeof payload.call_id === "string" && payload.call_id.trim()
    ? payload.call_id
    : null;
  if (!callId) return;
  const calls = toolCallSummaries(ctx);
  if (!calls) return;
  calls.delete(callId);
  calls.set(callId, { summary, lineOffset: ctx.lineOffset });
  while (calls.size > TOOL_CALL_STATE_LIMIT) {
    const oldest = calls.keys().next().value;
    if (!oldest) break;
    calls.delete(oldest);
  }
}

function rememberedToolCall(ctx: TailContext, payload: Record<string, unknown>): string | null {
  const callId = typeof payload.call_id === "string" && payload.call_id.trim()
    ? payload.call_id
    : null;
  if (!callId) return null;
  const call = toolCallSummaries(ctx)?.get(callId);
  if (!call) return null;
  ctx.usesLine?.(call.lineOffset);
  return call.summary;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function stableIdPart(value: string): string {
  return value.trim().replace(/[\s\u0000-\u001f\u007f]+/gu, "_");
}

function codexEventIdSuffix(entryType: string, payloadType: string, payload: Record<string, unknown>, lineOffset: number): string {
  if (entryType === "realtime_item" && typeof payload.id === "string" && payload.id.trim()) {
    return "realtime:" + stableIdPart(payload.id);
  }
  if (entryType === "response_item") {
    const payloadId = typeof payload.id === "string" ? stableIdPart(payload.id) : "";
    if (payloadId) return `response:${payloadType || "item"}:${payloadId}`;

    const callId = typeof payload.call_id === "string" ? stableIdPart(payload.call_id) : "";
    if (callId && (payloadType === "function_call_output" || payloadType === "custom_tool_call_output")) {
      return `response:${payloadType}:call:${callId}`;
    }
  }

  return `line:${lineOffset}`;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry === "string") {
      parts.push(entry);
      continue;
    }
    const record = metadataRecord(entry);
    if (!record) continue;
    if (typeof record.text === "string") parts.push(record.text);
    else if (typeof record.summary === "string") parts.push(record.summary);
    else if (typeof record.input_text === "string") parts.push(record.input_text);
  }
  return parts.join("\n\n");
}

const CODEX_HEARTBEAT_XML =
  /^\s*<heartbeat>\s*<automation_id>\s*([\w.-]+)\s*<\/automation_id>\s*<decision>\s*(DONT_NOTIFY|NOTIFY)\s*<\/decision>\s*<message>([\s\S]*?)<\/message>\s*<\/heartbeat>\s*$/u;

export function parseCodexHeartbeat(raw: string): { automationId: string; quiet: boolean; text: string } | null {
  const match = CODEX_HEARTBEAT_XML.exec(raw);
  const inner = match?.[3]?.trim();
  if (!match || !inner) return null;
  const text = inner
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
  return {
    automationId: match[1]!,
    quiet: match[2] === "DONT_NOTIFY",
    text,
  };
}

export function unwrapCodexHeartbeatMessage(raw: string): string {
  return parseCodexHeartbeat(raw)?.text ?? raw;
}

function textFromContent(content: unknown): string {
  return clip(messageText(content));
}

function assistantTextAndHeartbeat(
  content: unknown,
  fallbackText?: unknown,
): { summary: string; heartbeat?: { automationId: string; quiet: boolean } } {
  const raw = messageText(content) || (typeof fallbackText === "string" ? fallbackText : stringifyValue(fallbackText));
  const { text } = projectCodexAssistantText(raw);
  const parsed = parseCodexHeartbeat(text);
  if (parsed) {
    return {
      summary: clip(parsed.text),
      heartbeat: { automationId: parsed.automationId, quiet: parsed.quiet },
    };
  }
  return { summary: clip(text) };
}

function reasoningText(payload: Record<string, unknown>): string {
  return clip([textFromContent(payload.summary), textFromContent(payload.content)]
    .filter(Boolean)
    .join("\n\n"));
}

function completedItem(payload: Record<string, unknown>): Record<string, unknown> {
  return metadataRecord(payload.item) ?? payload;
}

function completedItemType(item: Record<string, unknown>): string {
  return String(item.type ?? item.kind ?? "").replace(/[_-]/gu, "").toLowerCase();
}

/** Codex's own material in a user message, split out by its adapter. Reads
 *  the whole text: summaries are clipped, and classification needs closes. */
function classifyUserMessage(content: unknown): ClassifiedPrompt | undefined {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((entry) => {
        const record = metadataRecord(entry);
        return typeof entry === "string" ? entry : typeof record?.text === "string" ? record.text : "";
      }).filter(Boolean).join("\n\n")
      : "";
  return text.trim() ? compactClassifiedPrompt(classifyCodexPrompt(text)) : undefined;
}

function codexKind(entryType: string, payloadType: string, payload: Record<string, unknown>): TailEventKind {
  if (entryType === "response_item") {
    if (payloadType === "message") {
      return payload.role === "user" ? "user" : payload.role === "assistant" ? "assistant" : "system";
    }
    if (payloadType === "function_call" || payloadType === "custom_tool_call" || payloadType === "web_search_call") {
      return "tool";
    }
    if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
      return "tool-result";
    }
    if (payloadType === "reasoning") return "system";
  }
  if ((entryType === "event_msg" && payloadType === "item_completed") || entryType === "item_completed") {
    const type = completedItemType(completedItem(payload));
    if (type === "agentmessage") return "assistant";
    if (["commandexecution", "mcptoolcall", "filechange"].includes(type)) return "tool-result";
    return "system";
  }
  if (entryType === "event_msg") {
    if (payloadType.endsWith("_end")) return "tool-result";
    if (payloadType.endsWith("_start")) return "tool";
    return "system";
  }
  if (entryType === "session_meta" || entryType === "turn_context") return "system";
  return "other";
}

function summarizeCodex(
  entryType: string,
  payloadType: string,
  payload: Record<string, unknown>,
  ctx: TailContext,
): { summary: string; heartbeat?: { automationId: string; quiet: boolean } } {
  if (entryType === "session_meta") {
    const id = typeof payload.id === "string" ? payload.id : "";
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    return { summary: clip(`session ${id}${cwd ? ` · ${cwd}` : ""}`) };
  }
  if (entryType === "turn_context") {
    const model = typeof payload.model === "string" ? payload.model : "";
    const effort = typeof payload.effort === "string" ? payload.effort : "";
    return { summary: clip(`turn context${model ? ` · ${model}` : ""}${effort ? ` · ${effort}` : ""}`) };
  }
  if ((entryType === "event_msg" && payloadType === "item_completed") || entryType === "item_completed") {
    const item = completedItem(payload);
    const type = completedItemType(item);
    if (type === "agentmessage") {
      const res = assistantTextAndHeartbeat(item.content, item.text);
      return { summary: res.summary || "[assistant]", ...(res.heartbeat ? { heartbeat: res.heartbeat } : {}) };
    }
    if (type === "commandexecution") {
      const cmd = item.command ?? item.cmd ?? item.argv;
      return { summary: clip(formatToolResult(item.aggregated_output ?? item.output, Array.isArray(cmd) ? cmd.join(" ") : stringifyValue(cmd))) };
    }
    if (type === "mcptoolcall") return { summary: clip(`${String(item.server ?? "mcp")} · ${String(item.tool ?? item.name ?? "tool")}`) };
    if (type === "filechange") {
      const paths = Array.isArray(item.changes) ? item.changes.map((change) => metadataRecord(change)?.path).filter(Boolean) : [];
      return { summary: clip(`file change · ${paths.join(", ") || stringifyValue(item.paths)}`) };
    }
    return { summary: clip(`[${String(item.type ?? item.kind ?? "item_completed")}]`) };
  }
  if (entryType === "event_msg") {
    if (payloadType === "task_started") return { summary: "task started" };
    if (payloadType === "task_complete") {
      const error = codexTaskCompleteError(payload);
      return { summary: error ? clip(`task failed · ${error}`) : "task complete" };
    }
    if (payloadType === "error") return { summary: clip(`error · ${stringifyValue(payload.message)}`) };
    if (payloadType === "turn_aborted") return { summary: `turn aborted · ${stringifyValue(payload.reason)}` };
    if (payloadType === "token_count") {
      const info = metadataRecord(payload.info);
      const usage = metadataRecord(info?.total_token_usage);
      const total = usage?.total_tokens;
      return { summary: typeof total === "number" ? `tokens · ${total}` : "tokens" };
    }
    if (payloadType.endsWith("_end")) {
      const command = Array.isArray(payload.command)
        ? payload.command.join(" ")
        : typeof payload.command === "string"
          ? payload.command
          : "";
      // Only append a command when there is a real one — otherwise the type
      // alone (no `type · type` echo).
      return { summary: command ? clip(`${payloadType} · ${command}`) : clip(payloadType) };
    }
    return { summary: clip(payloadType || "event") };
  }
  if (entryType === "response_item") {
    if (payloadType === "message") {
      if (payload.role === "assistant") {
        const res = assistantTextAndHeartbeat(payload.content);
        return { summary: res.summary || "[assistant]", ...(res.heartbeat ? { heartbeat: res.heartbeat } : {}) };
      }
      return { summary: textFromContent(payload.content) || `[${String(payload.role ?? "message")}]` };
    }
    if (payloadType === "reasoning") return { summary: reasoningText(payload) || "[reasoning]" };
    if (payloadType === "function_call") {
      const name = typeof payload.name === "string" ? payload.name : "function_call";
      const summary = clip(formatToolCall(name, payload.arguments));
      rememberToolCall(ctx, payload, summary);
      return { summary };
    }
    if (payloadType === "custom_tool_call") {
      const name = typeof payload.name === "string" ? payload.name : "custom_tool_call";
      const summary = clip(formatToolCall(name, payload.input));
      rememberToolCall(ctx, payload, summary);
      return { summary };
    }
    if (payloadType === "web_search_call") return { summary: "web_search" };
    if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
      return { summary: clip(formatToolResult(parseMaybeJson(payload.output), rememberedToolCall(ctx, payload))) };
    }
    return { summary: clip(`[${payloadType || entryType}]`) };
  }
  return { summary: clip(`[${entryType || "codex"}]`) };
}

// Apply the same item relationships as history before flattening and
// clipping summaries. Keep metadata and mirrors available in the raw tail.
function voiceSummary(
  type: string, payload: Record<string, unknown>, kind: TailEventKind, ctx: TailContext,
): Pick<TailEvent, "kind" | "summary"> | undefined {
  const state = ctx.state ?? {};
  if (type === "event_msg" && payload.type === "task_started") state.voiceTurn = payload.turn_id;
  const turn = payload.turn_id ?? state.voiceTurn;
  const turnId = typeof turn === "string" ? turn : undefined;
  if (type === "event_msg" && payload.type === "task_complete") {
    delete state.voiceTurn;
    delete state.codexVoice;
    return;
  }
  if (type !== "realtime_item" && kind !== "user" && kind !== "assistant") return;
  const context = (state.codexVoice ??= {
    reader: new CodexRealtime(), promoted: new Set<string>(),
  }) as { reader: CodexRealtime; promoted: Set<string>; since?: number };
  const { reader } = context;
  if (type === "realtime_item") {
    const item = decodeRealtimeItem(payload);
    if (!item) return;
    const speech = reader.observe(item, turnId);
    if (item.kind === "start") context.promoted.clear();
    if (speech || item.kind === "promotion" || item.kind === "input") context.since ??= ctx.lineOffset;
    return speech ? { kind: speech.role, summary: clip(speech.text) }
      : { kind: "system", summary: "session voice " + item.kind };
  }
  const item = completedItem(payload);
  const id = typeof item.id === "string" ? item.id : undefined;
  const text = messageText(item.content ?? item.text).trim();
  if (kind === "user") {
    const words = reader.user(text, id, turnId);
    if (words === undefined) return;
    if (context.since !== undefined) ctx.usesLine?.(context.since);
    context.since ??= ctx.lineOffset;
    return words ? { kind, summary: clip(words) } : { kind: "system", summary: "user_message" };
  }
  const projected = reader.assistant(text, id, turnId);
  if (!projected) return;
  if (context.since !== undefined) ctx.usesLine?.(context.since);
  if (projected.kind === "inline" && id) {
    if (context.promoted.has(id)) return { kind: "system", summary: "agent_message" };
    context.promoted.add(id);
  }
  return { kind: projected.kind === "activity" ? "system" : "assistant", summary: clip(projectCodexAssistantText(projected.text).text) };
}

function parseCodexLine(line: string, ctx: TailContext): TailEvent | null {
  const record = parseJsonRecord(line.trim());
  if (!record) return null;
  const entryType = typeof record.type === "string" ? record.type : "other";
  const payload = metadataRecord(record.payload) ?? record;
  const payloadType = typeof payload.type === "string" ? payload.type : "";
  const sessionId = typeof payload.id === "string" && entryType === "session_meta"
    ? payload.id
    : ctx.transcript.sessionId
      ?? basename(ctx.transcriptPath).replace(/\.jsonl$/, "");
  const cwd = ctx.transcript.cwd ?? ctx.process.cwd ?? "";
  const originalKind = codexKind(entryType, payloadType, payload);
  const voice = voiceSummary(entryType, payload, originalKind, ctx);
  const kind = voice?.kind ?? originalKind;
  const summarized = voice ? { summary: voice.summary } : summarizeCodex(entryType, payloadType, payload, ctx);
  const summary = summarized.summary;
  const heartbeat = summarized.heartbeat;
  const prompt = kind === "user" && entryType === "response_item" ? classifyUserMessage(payload.content) : undefined;
  const idSuffix = codexEventIdSuffix(entryType, payloadType, payload, ctx.lineOffset);

  return {
    id: `${SOURCE_NAME}:${sessionId}:${idSuffix}`,
    ts: parseTimestamp(record.timestamp) ?? parseTimestamp(payload.timestamp) ?? Date.now(),
    source: SOURCE_NAME,
    sessionId,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid || null,
    project: cwd ? basename(cwd) : ctx.transcript.project,
    cwd,
    harness: ctx.process.harness,
    kind,
    summary: summary || `[${entryType}]`,
    ...(prompt ? { prompt } : {}),
    ...(heartbeat ? { heartbeat } : {}),
    raw: record,
  };
}

/** Only events without an id of their own are numbered by their line. */
function codexEventAtLineOffset(event: TailEvent, lineOffset: number): TailEvent {
  const numbered = `${SOURCE_NAME}:${event.sessionId}:line:`;
  const id = `${numbered}${lineOffset}`;
  return !event.id.startsWith(numbered) || event.id === id ? event : { ...event, id };
}

export const CodexSource = {
  name: SOURCE_NAME,
  discoverProcesses(): Promise<DiscoveredProcess[]> {
    return discoverCodexProcesses();
  },
  discoverTranscripts(_processes: DiscoveredProcess[], scope: TailDiscoveryScope = "shallow", options?: { transcriptsOnly: boolean }): DiscoveredTranscript[] {
    return discoverCodexTranscripts(scope, options?.transcriptsOnly ?? false);
  },
  parseLine(line: string, ctx: TailContext): TailEvent | null {
    return parseCodexLine(line, ctx);
  },
  atLineOffset: codexEventAtLineOffset,
  findTranscript(sessionRef: string): DiscoveredTranscript | null {
    return findCodexTranscript(sessionRef);
  },
} satisfies TranscriptSource;

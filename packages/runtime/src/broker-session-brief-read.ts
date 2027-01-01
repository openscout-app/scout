import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { classifyHarnessPrompt } from "@openscout/agent-sessions/prompt-classifiers";
import { projectCodexAssistantText } from "@openscout/agent-sessions/adapters/codex/host-metadata";
import { codexTaskCompleteError, unwrapAntigravityToolArgs } from "@openscout/agent-sessions";
import { classifyClaudeCodePrompt } from "@openscout/agent-sessions/adapters/claude-code/prompt-markup";
import { classifyCodexPrompt } from "@openscout/agent-sessions/adapters/codex/prompt-markup";
import {
  OBSERVED_SESSION_BRIEF_LIMITS,
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type ObservedSessionActionSummary,
  type ObservedSessionActivity,
  type ObservedSessionActivityState,
  type ObservedSessionBrief,
  type ObservedSessionIdentity,
  type ObservedSessionInventory,
  type ObservedSessionMaterialFile,
  type ObservedSessionRadar,
  type ObservedSessionRadarRow,
  type ObservedSessionRead,
  type ObservedSessionWorkspaceFootprint,
} from "@openscout/protocol";
import {
  buildObservedSessionInventory,
  observedHarness,
  observedSessionKey,
  ObservedSessionReadError,
  selectObservedSession,
  missingObservedSession,
  type ObservedSessionReadDeps,
} from "./broker-observed-sessions-read.js";
import { claudeRadarReader } from "./in-place/claude-radar.js";
import { redactSessionText } from "./session-text-redaction.js";
import { readRadarWorkspace, readWorkspaceFootprint } from "./session-workspace.js";
import { detectEndOfTurnAsk, formatEndOfTurnAsk, type EndOfTurnAsk } from "./session-turn-ask.js";
import {
  getCachedTailDiscovery,
  scanReadOnlyTailDiscovery,
  TAIL_SHALLOW_DISCOVERY_WINDOW_MS,
} from "./tail/index.js";
import { CodexSource } from "./tail/codex-source.js";
import { modelFromTailRaw } from "./tail/session-model.js";
import type { DiscoveredTranscript } from "./tail/types.js";
import {
  expandSearchText,
  extractSessionAttribution,
  tokenizeQueryTerms,
  type SessionAttributionRecord,
  type SessionAttributionStore,
} from "./attribution/index.js";

export const SESSION_BRIEF_FULL_READ_MAX_BYTES = 512 * 1024;
export const SESSION_BRIEF_HEAD_READ_BYTES = 64 * 1024;
export const SESSION_BRIEF_TAIL_READ_BYTES = 256 * 1024;
export const SESSION_BRIEF_ACTIVE_WINDOW_MS = 30_000;
/**
 * Maximum age of an unclosed tool call before it is treated as abandoned rather
 * than actively running. Long enough for builds/tests inside one tool call,
 * short enough that crashed sessions from hours ago never show as `working`.
 */
export const SESSION_BRIEF_OPEN_ACTION_WINDOW_MS = 15 * 60_000;

const MAX_CONCURRENT_BRIEF_READS = 8;
const MAX_CONCURRENT_RADAR_READS = 4;
const RADAR_DEFAULT_LIMIT = 25;
const RADAR_MAX_LIMIT = 100;
const RADAR_MAX_CANDIDATE_SCANS = 200;
const RADAR_SCAN_CONCURRENCY = 8;
/** Default active roll-call window for radar: aligned to runtime `lifecycle.inactivityHours` (24h). */
export const RADAR_DEFAULT_MAX_AGE_SECONDS = 24 * 3_600;
export const RADAR_MAX_AGE_SECONDS_CAP = 365 * 86_400;

export type SessionBriefReadDeps = ObservedSessionReadDeps & {
  readClaudeDelivery?: ReturnType<typeof claudeRadarReader>;
  now?: () => number;
  /** Optional override for the default roll-call window in seconds (defaults to host `lifecycle.inactivityHours`). */
  defaultMaxAgeSeconds?: () => number;
  onActivity?: (harness: string, sessionId: string, state: string) => void;
  readWorkspaceFootprint?: (cwd: string | null) => Promise<ObservedSessionWorkspaceFootprint>;
  /** Optional persistent local swarm attribution store (cached incremental brief + FTS5). */
  attributionStore?: SessionAttributionStore | null;
  /** Live pending permission prompts owned by the broker for a given native session ID. */
  pendingPermissionsForSession?: (sessionId: string) => Array<{
    id: string;
    title: string;
    detail: string | null;
    text: string;
  }>;
};

export class SessionBriefError extends Error {
  constructor(
    public code: string,
    public status = 503,
  ) {
    super(code);
  }
}

const validParam = (value: unknown, maxLength = 1024): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= maxLength && !/[\x00-\x1f]/u.test(value);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function foldHomePrefix(text: string): string {
  const home = homedir();
  if (!home || home === sep) return text;
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  return text.split(prefix).join("~/");
}

/** Redact registered secrets BEFORE clipping so a token straddling the boundary never leaks. */
export function redactAndClip(text: string | null | undefined, maxChars: number): string | null {
  if (typeof text !== "string") return null;
  const scrubbed = foldHomePrefix(redactSessionText(text)).replace(/\s+/gu, " ").trim();
  if (!scrubbed) return null;
  if (scrubbed.length <= maxChars) return scrubbed;
  return maxChars <= 1 ? scrubbed.slice(0, maxChars) : `${scrubbed.slice(0, maxChars - 1)}…`;
}

export type BoundedTranscriptWindow = {
  headText: string;
  tailText: string;
  /** Aligned source bytes for normalized links, from the same snapshot as the brief. */
  tailBytes: Buffer;
  tailOffset: number;
  transcriptBytes: number;
  headTailTruncated: boolean;
  mtimeMs: number;
};

export async function readExactRange(
  fd: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fd.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

/**
 * Bounded head+tail transcript read with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`.
 * Never follows symlinks and never fails with 413 on huge active transcripts.
 */
export async function readBoundedTranscriptWindow(path: string): Promise<BoundedTranscriptWindow> {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  let fd: Awaited<ReturnType<typeof open>>;
  try {
    fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
  } catch {
    throw new SessionBriefError("session_brief_source_unavailable", 503);
  }

  try {
    const before = await fd.stat();
    if (!before.isFile()) {
      throw new SessionBriefError("session_brief_source_unavailable", 503);
    }
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let headText: string;
    let tailBytes: Buffer;
    let tailOffset = 0;
    let transcriptBytes: number;
    let headTailTruncated: boolean;

    if (before.size <= SESSION_BRIEF_FULL_READ_MAX_BYTES) {
      const fullBuffer = await readExactRange(fd, 0, before.size);
      const decoded = decoder.decode(fullBuffer);
      headText = decoded;
      tailBytes = fullBuffer;
      transcriptBytes = fullBuffer.byteLength;
      headTailTruncated = false;
    } else {
      const headRaw = await readExactRange(fd, 0, SESSION_BRIEF_HEAD_READ_BYTES);
      const lastHeadNewline = headRaw.lastIndexOf(0x0a);
      const headAligned = lastHeadNewline >= 0 ? headRaw.subarray(0, lastHeadNewline) : headRaw;

      const tailStart = before.size - SESSION_BRIEF_TAIL_READ_BYTES;
      const tailRaw = await readExactRange(fd, tailStart, SESSION_BRIEF_TAIL_READ_BYTES);
      const firstTailNewline = tailRaw.indexOf(0x0a);
      const tailAligned = firstTailNewline >= 0 ? tailRaw.subarray(firstTailNewline + 1) : Buffer.alloc(0);

      headText = decoder.decode(headAligned);
      tailBytes = tailAligned;
      tailOffset = tailStart + tailRaw.length - tailAligned.length;
      transcriptBytes = headRaw.byteLength + tailRaw.byteLength;
      headTailTruncated = true;
    }

    const after = await fd.stat();
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
      throw new SessionBriefError("session_brief_source_unavailable", 503);
    }

    return {
      headText,
      tailText: headTailTruncated ? decoder.decode(tailBytes) : headText,
      tailBytes,
      tailOffset,
      transcriptBytes,
      headTailTruncated,
      mtimeMs: after.mtimeMs,
    };
  } finally {
    await fd.close();
  }
}

function normalizeTimestamp(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value < 1e12 ? value * 1_000 : value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.round(numeric < 1e12 ? numeric * 1_000 : numeric);
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function extractRecordTimestamp(record: Record<string, unknown>, payload?: Record<string, unknown> | null): number | null {
  const candidates = [
    record.timestamp,
    record.created_at,
    record.createdAt,
    record.updated_at,
    record.updatedAt,
    record.time,
    record.ts,
    payload?.timestamp,
    payload?.completed_at,
    payload?.started_at,
  ];
  for (const candidate of candidates) {
    const ts = normalizeTimestamp(candidate);
    if (ts !== null) return ts;
  }
  return null;
}

function parseMaybeJsonObject(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function stripCodexHostDirectives(rawText: string): string {
  // The brief also omits unknown host directives from its single-line preview.
  return projectCodexAssistantText(rawText).text
    .split(/\r?\n/u)
    .filter((line) => !/^::[a-z][a-z0-9-]*\{.*\}$/u.test(line.trim()))
    .join("\n")
    .trim();
}

function extractContentText(content: unknown, allowedTypes?: ReadonlySet<string>): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry === "string") {
      if (entry.trim()) parts.push(entry.trim());
      continue;
    }
    if (!isRecord(entry)) continue;
    const type = typeof entry.type === "string" ? entry.type : "";
    if (allowedTypes && type && !allowedTypes.has(type)) continue;
    if (typeof entry.text === "string" && entry.text.trim()) {
      parts.push(entry.text.trim());
    } else if (!type && typeof entry.content === "string" && entry.content.trim()) {
      parts.push(entry.content.trim());
    }
  }
  return parts.join("\n").trim();
}

function extractPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const line of patchText.split(/\r?\n/u)) {
    const match = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/u.exec(line);
    const path = match?.[1]?.trim();
    if (path && !seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  }
  return paths;
}

function scopePathToCwd(rawPath: string, cwd: string | null): { display: string; withinCwd: string | null } {
  const cleaned = rawPath.trim();
  if (!cleaned || cleaned.length > 4096 || /[\x00-\x1f]/u.test(cleaned)) {
    return { display: cleaned, withinCwd: null };
  }
  if (!cwd || !isAbsolute(cwd)) {
    return { display: foldHomePrefix(cleaned), withinCwd: null };
  }
  const worktreeRoot = resolve(cwd);
  // Nearly every tool names a plain absolute path under the root, and a
  // transcript names hundreds. `relative` would return this same slice.
  if (sep === "/" && cleaned.startsWith(`${worktreeRoot}/`) && !/\/\.{0,2}(?:\/|$)/u.test(cleaned)) {
    const rel = cleaned.slice(worktreeRoot.length + 1);
    return { display: rel, withinCwd: rel };
  }
  const resolved = resolve(worktreeRoot, cleaned);
  const rel = relative(worktreeRoot, resolved);
  if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return { display: rel, withinCwd: rel };
  }
  return { display: foldHomePrefix(cleaned), withinCwd: null };
}

type TrackedAction = {
  id: string;
  kind: ObservedSessionActionSummary["kind"];
  tool: string;
  target: string | null;
  status: ObservedSessionActionSummary["status"];
  at: number | null;
  touchedPaths: Array<{ path: string; state: ObservedSessionMaterialFile["state"] }>;
  exitCode?: number | null;
  awaitingApproval?: boolean;
  approvalDescription?: string | null;
};

type TrackedQuestion = {
  id: string;
  tool: string;
  question: string;
  awaitingAnswer: boolean;
};

const SHELL_TOOLS = new Set([
  "bash",
  "exec_command",
  "shell",
  "shell_command",
  "local_shell",
  "run_command",
  "run",
]);
const WRITE_FILE_TOOLS = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "apply_patch",
  "edit_file",
  "write_file",
]);
const READ_FILE_TOOLS = new Set([
  "read",
  "view",
  "grep",
  "glob",
  "search",
  "read_file",
  "view_file",
]);
const SUBAGENT_TOOLS = new Set([
  "agent",
  "task",
  "spawn_agent",
  "invoke_subagent",
  "define_subagent",
]);
const QUESTION_TOOLS = new Set([
  "askuserquestion",
  "ask_question",
  "request_user_input",
]);

function firstStringField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function classifyToolAction(
  rawToolName: string,
  rawInput: unknown,
  cwd: string | null,
): Omit<TrackedAction, "id" | "status" | "at"> {
  const tool = redactAndClip(rawToolName || "tool", 64) ?? "tool";
  const lower = rawToolName.trim().toLowerCase();
  const parsedInput = parseMaybeJsonObject(rawInput);
  const inputObj = isRecord(parsedInput) ? parsedInput : null;

  if (lower === "apply_patch") {
    const patchText = typeof parsedInput === "string"
      ? parsedInput
      : inputObj
        ? firstStringField(inputObj, ["patch", "input", "diff"]) ?? ""
        : "";
    const patchPaths = extractPatchPaths(patchText);
    const scoped = patchPaths.map((p) => scopePathToCwd(p, cwd));
    const touchedPaths = scoped
      .filter((entry): entry is { display: string; withinCwd: string } => entry.withinCwd !== null)
      .map((entry) => ({ path: entry.withinCwd, state: "modified" as const }));
    const firstDisplay = scoped[0]?.display ?? null;
    const rawTarget = firstDisplay
      ? scoped.length > 1
        ? `${firstDisplay} (+${scoped.length - 1} more)`
        : firstDisplay
      : null;
    return {
      kind: "file_change",
      tool,
      target: redactAndClip(rawTarget, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
      touchedPaths,
    };
  }

  if (SHELL_TOOLS.has(lower)) {
    let command: string | null = null;
    if (inputObj) {
      command = firstStringField(inputObj, ["command", "cmd", "CommandLine", "script"]);
      if (!command) {
        const arr = inputObj.command ?? inputObj.cmd;
        if (Array.isArray(arr)) {
          const joined = arr.filter((part): part is string => typeof part === "string").join(" ").trim();
          if (joined) command = joined;
        }
      }
    } else if (typeof parsedInput === "string" && parsedInput.trim()) {
      command = parsedInput.trim();
    }
    return {
      kind: "command",
      tool,
      target: redactAndClip(command, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
      touchedPaths: [],
    };
  }

  if (SUBAGENT_TOOLS.has(lower)) {
    const label = inputObj
      ? firstStringField(inputObj, ["description", "agentName", "Role", "TypeName", "name", "prompt", "Prompt"])
      : typeof parsedInput === "string"
        ? parsedInput
        : null;
    return {
      kind: "subagent",
      tool,
      target: redactAndClip(label, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
      touchedPaths: [],
    };
  }

  const rawFilePath = inputObj
    ? firstStringField(inputObj, ["file_path", "filePath", "path", "Path", "notebook_path", "notebookPath"])
    : null;

  if (WRITE_FILE_TOOLS.has(lower)) {
    const scoped = rawFilePath ? scopePathToCwd(rawFilePath, cwd) : null;
    return {
      kind: "file_change",
      tool,
      target: redactAndClip(scoped?.display ?? null, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
      touchedPaths: scoped?.withinCwd ? [{ path: scoped.withinCwd, state: "modified" }] : [],
    };
  }

  if (READ_FILE_TOOLS.has(lower)) {
    const scoped = rawFilePath ? scopePathToCwd(rawFilePath, cwd) : null;
    const pattern = inputObj
      ? firstStringField(inputObj, ["pattern", "Pattern", "query", "Query", "q", "regex", "search"])
      : null;
    const targetCandidate = pattern && (lower === "grep" || lower === "glob" || lower === "search")
      ? scoped?.display
        ? `${pattern} (${scoped.display})`
        : pattern
      : scoped?.display ?? pattern;
    return {
      kind: "tool_call",
      tool,
      target: redactAndClip(targetCandidate, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
      touchedPaths: scoped?.withinCwd ? [{ path: scoped.withinCwd, state: "read" }] : [],
    };
  }

  // Generic tool call: extract only safe descriptor keys, NEVER file content or diff bodies.
  const safeSubject = rawFilePath
    ? scopePathToCwd(rawFilePath, cwd).display
    : inputObj
      ? firstStringField(inputObj, [
          "pattern",
          "query",
          "url",
          "uri",
          "Uri",
          "description",
          "Description",
          "title",
          "name",
          "action",
          "Action",
          "ref",
          "project",
          "ToolName",
        ])
      : null;

  return {
    kind: "tool_call",
    tool,
    target: redactAndClip(safeSubject, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
    touchedPaths: [],
  };
}

function extractQuestionPrompt(rawInput: unknown): string {
  const parsed = parseMaybeJsonObject(rawInput);
  if (!isRecord(parsed)) return "Question awaiting answer";
  const questions = Array.isArray(parsed.questions) ? parsed.questions : [];
  const first = questions.find(isRecord);
  const q = (first && firstStringField(first, ["question", "header", "prompt"]))
    ?? firstStringField(parsed, ["question", "prompt", "message", "description"]);
  return q ? redactSessionText(q) : "Question awaiting answer";
}

function extractHeaderExitCode(rawResultContent: unknown): number | null {
  let text = "";
  if (typeof rawResultContent === "string") {
    text = rawResultContent.slice(0, 512);
  } else if (isRecord(rawResultContent)) {
    if (typeof rawResultContent.exit_code === "number" && Number.isFinite(rawResultContent.exit_code)) {
      return rawResultContent.exit_code;
    }
    if (typeof rawResultContent.exitCode === "number" && Number.isFinite(rawResultContent.exitCode)) {
      return rawResultContent.exitCode;
    }
    const candidate = firstStringField(rawResultContent, ["output", "content", "text"]);
    if (candidate) text = candidate.slice(0, 512);
  } else if (Array.isArray(rawResultContent) && rawResultContent.length > 0) {
    const first = rawResultContent[0];
    if (typeof first === "string") text = first.slice(0, 512);
    else if (isRecord(first) && typeof first.text === "string") text = first.text.slice(0, 512);
  }
  if (!text) return null;
  const match = /(?:process exited with code|command exited with code|exit code:?)\s*(-?\d+)/iu.exec(text);
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

type ParsedJsonLine = {
  record: Record<string, unknown>;
  ts: number | null;
};

function parseJsonLines(text: string): ParsedJsonLine[] {
  const out: ParsedJsonLine[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) continue;
      const payload = isRecord(parsed.payload) ? parsed.payload : null;
      out.push({ record: parsed, ts: extractRecordTimestamp(parsed, payload) });
    } catch {
      // Skip incomplete/corrupt lines (e.g. an active writer mid-flush at EOF).
    }
  }
  return out;
}

function recordTouchMapAdd(
  files: Map<string, ObservedSessionMaterialFile>,
  path: string,
  state: ObservedSessionMaterialFile["state"],
  at: number | null,
): void {
  const existing = files.get(path);
  if (existing) {
    existing.touches += 1;
    if (state === "modified" && existing.state === "read") {
      existing.state = "modified";
    }
    if (at !== null) {
      existing.lastTouchedAt = Math.max(existing.lastTouchedAt ?? 0, at);
    }
    return;
  }
  files.set(path, {
    path,
    state,
    touches: 1,
    lastTouchedAt: at,
  });
}

/** One brief blocker line with the kind of thing that blocks. */
export type ProjectedBriefBlocker = {
  kind: "approval" | "question" | "choice" | "stated_blocker" | "failure" | "error";
  text: string;
  options?: string[];
};

export type ProjectedTranscript = {
  cwd: string | null;
  model: string | null;
  goal: string | null;
  latestIntent: string | null;
  recentActions: ObservedSessionActionSummary[];
  touchedFiles: ObservedSessionMaterialFile[];
  activity: ObservedSessionActivity;
  blockers: string[];
  /** `blockers` with their kinds, in the same order. */
  blockerDetails: ProjectedBriefBlocker[];
  /** What the final reply of a finished turn left for the operator, if anything. */
  endOfTurnAsk: EndOfTurnAsk | null;
  /**
   * When the passing of time alone changes this projection: a turn or an open
   * tool call that is `working` now stops counting then. Null when only the
   * transcript or its discovery row can change it. `ageSeconds` always moves.
   */
  changesAt: number | null;
};

function verifyObservedIdentity(
  lines: readonly ParsedJsonLine[],
  identity: ObservedSessionIdentity,
  isSubagentTranscript: boolean,
): { firstCwd: string | null } {
  const ids = new Set<string>();
  let firstCwd: string | null = null;
  for (const { record } of lines) {
    let candidateId: unknown;
    if (identity.harness === "claude") {
      candidateId = record.session_id ?? record.sessionId;
    } else if (identity.harness === "codex" && record.type === "session_meta") {
      candidateId = isRecord(record.payload) ? record.payload.id : undefined;
    } else if (identity.harness === "pi" && record.type === "session") {
      candidateId = record.id;
    }
    if (typeof candidateId === "string" && candidateId.trim()) {
      ids.add(candidateId.trim());
    }
    if (!firstCwd) {
      const context = identity.harness === "codex" && (record.type === "session_meta" || record.type === "turn_context")
        ? (isRecord(record.payload) ? record.payload : null)
        : record;
      if (typeof context?.cwd === "string" && isAbsolute(context.cwd.trim())) {
        firstCwd = resolve(context.cwd.trim());
      }
    }
  }
  if (!isSubagentTranscript && ids.size > 0 && !ids.has(identity.nativeSessionId)) {
    throw new SessionBriefError("session_brief_identity_mismatch", 409);
  }
  return { firstCwd };
}

function extractHeadGoalAndTouches(
  headLines: readonly ParsedJsonLine[],
  harness: string,
  cwd: string | null,
  includeTouches: boolean,
  touchedMap: Map<string, ObservedSessionMaterialFile>,
): string | null {
  let goal: string | null = null;
  const openHeadTools = new Map<string, TrackedAction>();
  let seq = 0;

  for (const { record, ts } of headLines) {
    if (harness === "claude") {
      const type = typeof record.type === "string" ? record.type : "";
      if (type === "user") {
        const message = isRecord(record.message) ? record.message : null;
        const content = message?.content ?? record.content;
        const toolResults = Array.isArray(content)
          ? content.filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.type === "tool_result")
          : [];
        if (includeTouches) {
          for (const tr of toolResults) {
            const id = firstStringField(tr, ["tool_use_id", "id"]);
            const tracked = id ? openHeadTools.get(id) : undefined;
            if (tracked && tr.is_error !== true) {
              for (const touch of tracked.touchedPaths) {
                recordTouchMapAdd(touchedMap, touch.path, touch.state, ts ?? tracked.at);
              }
            }
            if (id) openHeadTools.delete(id);
          }
        }
        if (Array.isArray(content) && content.length > 0 && toolResults.length === content.length) {
          continue;
        }
        if (!goal && record.isMeta !== true) {
          const rawText = extractContentText(content, new Set(["text", "input_text"]));
          if (rawText) {
            const classified = classifyClaudeCodePrompt(rawText, { meta: record.isMeta === true });
            if (!classified.harnessOnly) {
              const paste = classified.parts.find((part) => part.kind === "paste");
              const candidate = classified.words.trim() || (paste?.kind === "paste" ? paste.text.trim() : "");
              if (candidate) goal = candidate;
            }
          }
        }
      } else if (includeTouches && type === "assistant") {
        const message = isRecord(record.message) ? record.message : null;
        const content = message?.content ?? record.content;
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!isRecord(part) || part.type !== "tool_use") continue;
            const id = firstStringField(part, ["id", "tool_use_id"]) ?? `head:${++seq}`;
            const name = firstStringField(part, ["name", "tool_name"]) ?? "tool";
            openHeadTools.set(id, { ...classifyToolAction(name, part.input, cwd), id, status: "running", at: ts });
          }
        }
      } else if (includeTouches && type === "tool_use") {
        const id = firstStringField(record, ["tool_use_id", "id"]) ?? `head:${++seq}`;
        const name = firstStringField(record, ["tool_name", "name"]) ?? "tool";
        openHeadTools.set(id, { ...classifyToolAction(name, record.input, cwd), id, status: "running", at: ts });
      } else if (includeTouches && type === "tool_result") {
        const id = firstStringField(record, ["tool_use_id", "id"]);
        const tracked = id ? openHeadTools.get(id) : undefined;
        if (tracked && record.is_error !== true) {
          for (const touch of tracked.touchedPaths) {
            recordTouchMapAdd(touchedMap, touch.path, touch.state, ts ?? tracked.at);
          }
        }
        if (id) openHeadTools.delete(id);
      }
    } else if (harness === "codex") {
      const type = typeof record.type === "string" ? record.type : "";
      const payload = isRecord(record.payload) ? record.payload : null;
      if (!payload) continue;
      if (!goal && type === "response_item" && payload.type === "message" && payload.role === "user") {
        const rawText = extractContentText(payload.content, new Set(["input_text", "text"]));
        const words = rawText ? classifyCodexPrompt(rawText).words.trim() : "";
        if (words) goal = words;
      } else if (!goal && type === "event_msg" && payload.type === "user_message" && typeof payload.message === "string") {
        const words = classifyCodexPrompt(payload.message).words.trim();
        if (words) goal = words;
      } else if (includeTouches && type === "response_item" && (payload.type === "function_call" || payload.type === "custom_tool_call")) {
        const id = firstStringField(payload, ["call_id", "id"]) ?? `head:${++seq}`;
        const name = firstStringField(payload, ["name"]) ?? "tool";
        openHeadTools.set(id, {
          ...classifyToolAction(name, payload.arguments ?? payload.input, cwd),
          id,
          status: "running",
          at: ts,
        });
      } else if (includeTouches && type === "response_item" && (payload.type === "function_call_output" || payload.type === "custom_tool_call_output")) {
        const id = firstStringField(payload, ["call_id"]);
        const tracked = id ? openHeadTools.get(id) : undefined;
        const exitCode = extractHeaderExitCode(payload.output);
        if (tracked && (exitCode === null || exitCode === 0)) {
          for (const touch of tracked.touchedPaths) {
            recordTouchMapAdd(touchedMap, touch.path, touch.state, ts ?? tracked.at);
          }
        }
        if (id) openHeadTools.delete(id);
      }
    } else if (harness === "pi") {
      if (record.type === "message" && isRecord(record.message)) {
        const msg = record.message;
        if (!goal && msg.role === "user") {
          const text = extractContentText(msg.content, new Set(["text", "input_text"]));
          if (text) goal = classifyHarnessPrompt(harness, text)?.words ?? text;
        } else if (includeTouches && msg.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!isRecord(part) || part.type !== "toolCall") continue;
            const id = firstStringField(part, ["id"]) ?? `head:${++seq}`;
            const name = firstStringField(part, ["name"]) ?? "tool";
            openHeadTools.set(id, {
              ...classifyToolAction(name, part.arguments ?? part.input, cwd),
              id,
              status: "running",
              at: ts,
            });
          }
        } else if (includeTouches && msg.role === "toolResult") {
          const id = firstStringField(msg, ["toolCallId"]);
          const tracked = id ? openHeadTools.get(id) : undefined;
          if (tracked && msg.isError !== true && msg.is_error !== true) {
            for (const touch of tracked.touchedPaths) {
              recordTouchMapAdd(touchedMap, touch.path, touch.state, ts ?? tracked.at);
            }
          }
          if (id) openHeadTools.delete(id);
        }
      }
    } else if (harness === "antigravity") {
      const stepIndex = typeof record.step_index === "number" && Number.isSafeInteger(record.step_index)
        ? record.step_index
        : null;
      if (!goal && record.type === "USER_INPUT" && record.source === "USER_EXPLICIT" && typeof record.content === "string") {
        const request = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|<ADDITIONAL_METADATA>|$)/u.exec(record.content);
        const text = (request?.[1] ?? record.content.split("<ADDITIONAL_METADATA>", 1)[0] ?? "").trim();
        if (text) goal = classifyHarnessPrompt(harness, text)?.words ?? text;
      } else if (includeTouches && record.type === "PLANNER_RESPONSE" && stepIndex !== null) {
        const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        for (const [offset, call] of calls.entries()) {
          if (!isRecord(call) || typeof call.name !== "string") continue;
          const id = `ag:${stepIndex + offset + 1}`;
          openHeadTools.set(id, {
            ...classifyToolAction(call.name, unwrapAntigravityToolArgs(call.args), cwd),
            id,
            status: "running",
            at: ts,
          });
        }
      } else if (includeTouches && record.type === "GENERIC" && record.source === "MODEL" && stepIndex !== null) {
        const id = `ag:${stepIndex}`;
        const tracked = openHeadTools.get(id);
        const exitCode = extractHeaderExitCode(record.content);
        const failed = record.status === "ERROR" || (exitCode !== null && exitCode !== 0);
        if (tracked && !failed) {
          for (const touch of tracked.touchedPaths) {
            recordTouchMapAdd(touchedMap, touch.path, touch.state, ts ?? tracked.at);
          }
        }
        openHeadTools.delete(id);
      }
    }

    if (goal && !includeTouches) break;
  }

  return redactAndClip(goal, OBSERVED_SESSION_BRIEF_LIMITS.goalChars);
}

export function projectTranscriptBrief(input: {
  identity: ObservedSessionIdentity;
  transcript: DiscoveredTranscript;
  window: BoundedTranscriptWindow;
   fallbackCwd: string | null;
  nowMs: number;
}): ProjectedTranscript {
  const { identity, transcript, window, fallbackCwd, nowMs } = input;
  const headLines = parseJsonLines(window.headText);
  const tailLines = window.headTailTruncated ? parseJsonLines(window.tailText) : headLines;
  const isSubagent = Boolean(transcript.subagentId);

  const headIdentity = verifyObservedIdentity(headLines, identity, isSubagent);
  const tailIdentity = window.headTailTruncated
    ? verifyObservedIdentity(tailLines, identity, isSubagent)
    : headIdentity;

  const cwd = fallbackCwd ?? headIdentity.firstCwd ?? tailIdentity.firstCwd ?? null;
  let modelRaw: string | null = transcript.model?.trim() || null;
  for (const { record } of headLines) {
    const named = modelFromTailRaw(record);
    if (named) modelRaw = named;
  }
  if (window.headTailTruncated) {
    for (const { record } of tailLines) {
      const named = modelFromTailRaw(record);
      if (named) modelRaw = named;
    }
  }
  const model = redactAndClip(modelRaw, OBSERVED_SESSION_BRIEF_LIMITS.modelChars);
  const touchedMap = new Map<string, ObservedSessionMaterialFile>();
  const goal = extractHeadGoalAndTouches(
    headLines,
    identity.harness,
    cwd,
    window.headTailTruncated,
    touchedMap,
  );

  const actions: TrackedAction[] = [];
  const openActions = new Map<string, TrackedAction>();
  const openQuestions = new Map<string, TrackedQuestion>();
  const streamTextByIndex = new Map<number, string>();
  let latestIntentRaw: string | null = null;
  // The newest agent reply not followed by a tool call or operator message.
  let finalReplyRaw: string | null = null;
  let latestRecordAt: number | null = null;
  let turnOpen = false;
  let lastStepFailed = false;
  let lastFatalErrorText: string | null = null;
  let actionSeq = 0;

  const pushAction = (id: string, name: string, rawInput: unknown, at: number | null): void => {
    finalReplyRaw = null;
    const lower = name.trim().toLowerCase();
    if (QUESTION_TOOLS.has(lower)) {
      openQuestions.set(id, {
        id,
        tool: redactAndClip(name, 64) ?? "AskUserQuestion",
        question: extractQuestionPrompt(rawInput),
        awaitingAnswer: true,
      });
      return;
    }
    const classified = classifyToolAction(name, rawInput, cwd);
    const tracked: TrackedAction = {
      ...classified,
      id,
      status: "running",
      at,
    };
    actions.push(tracked);
    openActions.set(id, tracked);
  };

  const resolveAction = (
    id: string | null,
    failed: boolean,
    at: number | null,
    exitCode: number | null = null,
  ): void => {
    if (!id) return;
    const question = openQuestions.get(id);
    if (question) {
      question.awaitingAnswer = false;
      openQuestions.delete(id);
      lastStepFailed = failed;
      return;
    }
    const tracked = openActions.get(id);
    if (!tracked) return;
    tracked.status = failed ? "failed" : "completed";
    tracked.awaitingApproval = false;
    tracked.exitCode = exitCode;
    openActions.delete(id);
    lastStepFailed = failed;
    if (!failed) {
      lastFatalErrorText = null;
      for (const touch of tracked.touchedPaths) {
        recordTouchMapAdd(touchedMap, touch.path, touch.state, at ?? tracked.at);
      }
    }
  };

  const startFreshTurn = (): void => {
    // Starting a new operator turn supersedes stale open state from an earlier interrupted turn.
    for (const stale of openActions.values()) {
      if (stale.status === "running") stale.status = "completed";
    }
    openActions.clear();
    openQuestions.clear();
    streamTextByIndex.clear();
    finalReplyRaw = null;
    turnOpen = true;
    lastStepFailed = false;
    lastFatalErrorText = null;
  };

  for (const { record, ts } of tailLines) {
    if (ts !== null) {
      latestRecordAt = latestRecordAt === null ? ts : Math.max(latestRecordAt, ts);
    }

    if (identity.harness === "claude") {
      const type = typeof record.type === "string" ? record.type : "";
      if (type === "system") {
        if (record.subtype === "turn_duration") {
          turnOpen = false;
        }
      } else if (type === "user") {
        const message = isRecord(record.message) ? record.message : null;
        const content = message?.content ?? record.content;
        const toolResults = Array.isArray(content)
          ? content.filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.type === "tool_result")
          : [];
        for (const tr of toolResults) {
          const id = firstStringField(tr, ["tool_use_id", "id"]);
          const exitCode = extractHeaderExitCode(tr.content);
          resolveAction(id, tr.is_error === true, ts, exitCode);
        }
        if (Array.isArray(content) && content.length > 0 && toolResults.length === content.length) {
          turnOpen = true;
          continue;
        }
        startFreshTurn();
      } else if (type === "assistant") {
        turnOpen = true;
        const message = isRecord(record.message) ? record.message : null;
        const content = message?.content ?? record.content;
        if (typeof content === "string" && content.trim()) {
          latestIntentRaw = content.trim();
          finalReplyRaw = latestIntentRaw;
          lastStepFailed = false;
          lastFatalErrorText = null;
        } else if (Array.isArray(content)) {
          const textParts: string[] = [];
          let sawToolUse = false;
          for (const part of content) {
            if (!isRecord(part)) continue;
            if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
              textParts.push(part.text.trim());
            } else if (part.type === "tool_use") {
              sawToolUse = true;
              const id = firstStringField(part, ["id", "tool_use_id"]) ?? `act:${++actionSeq}`;
              const name = firstStringField(part, ["name", "tool_name"]) ?? "tool";
              pushAction(id, name, part.input, ts);
            }
          }
          if (textParts.length > 0) {
            latestIntentRaw = textParts.join("\n").trim();
            finalReplyRaw = sawToolUse ? null : latestIntentRaw;
            lastStepFailed = false;
            lastFatalErrorText = null;
          }
        }
        const stopReason = (message && firstStringField(message, ["stop_reason"])) ?? firstStringField(record, ["stop_reason"]);
        if (stopReason === "end_turn" || stopReason === "stop_sequence") {
          turnOpen = false;
        }
      } else if (type === "tool_use") {
        turnOpen = true;
        const id = firstStringField(record, ["tool_use_id", "id"]) ?? `act:${++actionSeq}`;
        const name = firstStringField(record, ["tool_name", "name"]) ?? "tool";
        pushAction(id, name, record.input, ts);
      } else if (type === "tool_result") {
        turnOpen = true;
        const id = firstStringField(record, ["tool_use_id", "id"]);
        const exitCode = extractHeaderExitCode(record.content);
        resolveAction(id, record.is_error === true, ts, exitCode);
      } else if (type === "stream_event" && isRecord(record.event)) {
        turnOpen = true;
        const ev = record.event;
        const evType = typeof ev.type === "string" ? ev.type : "";
        if (evType === "message_start") {
          streamTextByIndex.clear();
        } else if (evType === "content_block_start" && isRecord(ev.content_block) && ev.content_block.type === "text") {
          const idx = typeof ev.index === "number" ? ev.index : 0;
          const initial = typeof ev.content_block.text === "string" ? ev.content_block.text : "";
          streamTextByIndex.set(idx, initial);
          if (initial.trim()) latestIntentRaw = initial.trim();
        } else if (evType === "content_block_delta" && isRecord(ev.delta) && ev.delta.type === "text_delta") {
          const idx = typeof ev.index === "number" ? ev.index : 0;
          const next = (streamTextByIndex.get(idx) ?? "") + (typeof ev.delta.text === "string" ? ev.delta.text : "");
          streamTextByIndex.set(idx, next);
          if (next.trim()) {
            latestIntentRaw = next.trim();
            lastStepFailed = false;
          }
        } else if (evType === "message_delta" && isRecord(ev.delta) && ev.delta.stop_reason === "end_turn") {
          turnOpen = false;
        }
      } else if (type === "result") {
        turnOpen = false;
        openQuestions.clear();
        if (record.is_error === true || record.subtype === "error") {
          lastStepFailed = true;
          const errText = firstStringField(record, ["error", "message"]) ?? "Turn failed";
          lastFatalErrorText = errText;
        } else {
          lastStepFailed = false;
          lastFatalErrorText = null;
        }
      } else if (type === "error") {
        turnOpen = false;
        lastStepFailed = true;
        const errObj = isRecord(record.error) ? record.error : null;
        lastFatalErrorText = (errObj && firstStringField(errObj, ["message"]))
          ?? firstStringField(record, ["message"])
          ?? "Session error";
      }
    } else if (identity.harness === "codex") {
      const type = typeof record.type === "string" ? record.type : "";
      const payload = isRecord(record.payload) ? record.payload : null;
      if (!payload) continue;
      if (type === "event_msg") {
        const evType = typeof payload.type === "string" ? payload.type : "";
        if (evType === "task_started") {
          startFreshTurn();
        } else if (evType === "user_message") {
          startFreshTurn();
        } else if (evType === "agent_message" && typeof payload.message === "string") {
          const cleaned = stripCodexHostDirectives(payload.message);
          if (cleaned) {
            latestIntentRaw = cleaned;
            finalReplyRaw = cleaned;
            lastStepFailed = false;
            lastFatalErrorText = null;
          }
          if (payload.phase === "final" || payload.phase === "final_answer") {
            turnOpen = false;
          }
        } else if (evType === "exec_approval_request" || evType === "apply_patch_approval_request") {
          const callId = firstStringField(payload, ["call_id", "id"]) ?? `approval:${++actionSeq}`;
          const existing = openActions.get(callId);
          const desc = firstStringField(payload, ["reason", "message"]);
          if (existing) {
            existing.awaitingApproval = true;
            existing.approvalDescription = desc;
          } else {
            const toolName = evType === "apply_patch_approval_request" ? "apply_patch" : "exec_command";
            pushAction(callId, toolName, payload, ts);
            const created = openActions.get(callId);
            if (created) {
              created.awaitingApproval = true;
              created.approvalDescription = desc;
            }
          }
        } else if (evType === "request_user_input") {
          const callId = firstStringField(payload, ["call_id", "id"]) ?? `q:${++actionSeq}`;
          openQuestions.set(callId, {
            id: callId,
            tool: "request_user_input",
            question: extractQuestionPrompt(payload),
            awaitingAnswer: true,
          });
        } else if (evType === "patch_apply_end") {
          const callId = firstStringField(payload, ["call_id"]);
          resolveAction(callId, payload.success === false, ts);
        } else if (evType === "task_complete" || evType === "turn_aborted") {
          turnOpen = false;
          openQuestions.clear();
          if (evType === "task_complete") {
            lastFatalErrorText = codexTaskCompleteError(payload);
            lastStepFailed = lastFatalErrorText !== null;
          }
        } else if (evType === "error") {
          turnOpen = false;
          lastStepFailed = true;
          lastFatalErrorText = firstStringField(payload, ["message"]) ?? "Session error";
        }
      } else if (type === "response_item") {
        const itemType = typeof payload.type === "string" ? payload.type : "";
        if (itemType === "message") {
          if (payload.role === "user") {
            startFreshTurn();
          } else if (payload.role === "assistant") {
            const rawText = extractContentText(payload.content, new Set(["output_text", "text"]));
            const cleaned = rawText ? stripCodexHostDirectives(rawText) : "";
            if (cleaned) {
              latestIntentRaw = cleaned;
              finalReplyRaw = cleaned;
              lastStepFailed = false;
              lastFatalErrorText = null;
            }
            if (payload.phase === "final" || payload.phase === "final_answer") {
              turnOpen = false;
            } else {
              turnOpen = true;
            }
          }
        } else if (itemType === "function_call" || itemType === "custom_tool_call") {
          turnOpen = true;
          const id = firstStringField(payload, ["call_id", "id"]) ?? `act:${++actionSeq}`;
          const name = firstStringField(payload, ["name"]) ?? "tool";
          pushAction(id, name, payload.arguments ?? payload.input, ts);
        } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
          turnOpen = true;
          const id = firstStringField(payload, ["call_id"]);
          const exitCode = extractHeaderExitCode(payload.output);
          const failed = payload.is_error === true || (exitCode !== null && exitCode !== 0);
          resolveAction(id, failed, ts, exitCode);
        } else if (itemType === "web_search_call") {
          const failed = payload.status === "failed";
          const queryObj = isRecord(payload.action) ? payload.action : null;
          const query = queryObj ? firstStringField(queryObj, ["query", "pattern", "url"]) : null;
          actions.push({
            id: `web:${++actionSeq}`,
            kind: "tool_call",
            tool: "web_search",
            target: redactAndClip(query, OBSERVED_SESSION_BRIEF_LIMITS.targetChars),
            status: failed ? "failed" : "completed",
            at: ts,
            touchedPaths: [],
          });
          lastStepFailed = failed;
        }
      }
    } else if (identity.harness === "pi") {
      if (record.type === "message" && isRecord(record.message)) {
        const msg = record.message;
        if (msg.role === "user") {
          startFreshTurn();
        } else if (msg.role === "assistant") {
          const content = Array.isArray(msg.content) ? msg.content : [];
          const textParts: string[] = [];
          let sawToolCall = false;
          for (const part of content) {
            if (!isRecord(part)) continue;
            if ((part.type === "text" || part.type === "output_text") && typeof part.text === "string" && part.text.trim()) {
              textParts.push(part.text.trim());
            } else if (part.type === "toolCall") {
              sawToolCall = true;
              const id = firstStringField(part, ["id"]) ?? `act:${++actionSeq}`;
              const name = firstStringField(part, ["name"]) ?? "tool";
              pushAction(id, name, part.arguments ?? part.input, ts);
            }
          }
          if (textParts.length > 0) {
            latestIntentRaw = textParts.join("\n").trim();
            finalReplyRaw = sawToolCall ? null : latestIntentRaw;
            lastStepFailed = false;
            lastFatalErrorText = null;
          }
          if (msg.stopReason === "error") {
            turnOpen = false;
            lastStepFailed = true;
            lastFatalErrorText = firstStringField(msg, ["errorMessage", "error"]) ?? "Turn failed";
          } else {
            turnOpen = sawToolCall || msg.stopReason === "toolUse";
          }
        } else if (msg.role === "toolResult") {
          turnOpen = true;
          const id = firstStringField(msg, ["toolCallId"]);
          const failed = msg.isError === true || msg.is_error === true;
          resolveAction(id, failed, ts);
        }
      }
    } else if (identity.harness === "antigravity") {
      const stepIndex = typeof record.step_index === "number" && Number.isSafeInteger(record.step_index)
        ? record.step_index
        : null;
      if (record.type === "USER_INPUT" && record.source === "USER_EXPLICIT") {
        startFreshTurn();
      } else if (record.type === "PLANNER_RESPONSE") {
        if (typeof record.content === "string" && record.content.trim()) {
          latestIntentRaw = record.content.trim();
          finalReplyRaw = latestIntentRaw;
          lastStepFailed = false;
          lastFatalErrorText = null;
        }
        const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        if (calls.length > 0 && stepIndex !== null) {
          turnOpen = true;
          for (const [offset, call] of calls.entries()) {
            if (!isRecord(call) || typeof call.name !== "string") continue;
            const callKey = `ag:${stepIndex + offset + 1}`;
            pushAction(callKey, call.name, unwrapAntigravityToolArgs(call.args), ts);
          }
        } else {
          turnOpen = false;
        }
      } else if (record.type === "GENERIC" && record.source === "MODEL" && stepIndex !== null) {
        const callKey = `ag:${stepIndex}`;
        const exitCode = extractHeaderExitCode(record.content);
        const failed = record.status === "ERROR" || (exitCode !== null && exitCode !== 0);
        resolveAction(callKey, failed, ts, exitCode);
        turnOpen = true;
      }
    }
  }

  const totalParsedLines = headLines.length + (window.headTailTruncated ? tailLines.length : 0);
  const lastActivityAt = latestRecordAt
    ?? (transcript.lastEventAt && Number.isFinite(transcript.lastEventAt) ? Math.round(transcript.lastEventAt) : null)
    ?? (totalParsedLines > 0 && window.mtimeMs > 0 ? Math.round(window.mtimeMs) : null);
  const ageSeconds = lastActivityAt !== null
    ? Math.max(0, Math.floor((nowMs - lastActivityAt) / 1_000))
    : null;

  const blockers: string[] = [];
  const blockerDetails: ProjectedBriefBlocker[] = [];
  const pushBlocker = (
    raw: string | null | undefined,
    kind: ProjectedBriefBlocker["kind"],
    options?: readonly string[],
  ): void => {
    if (blockers.length >= OBSERVED_SESSION_BRIEF_LIMITS.blockers) return;
    const formatted = redactAndClip(raw, OBSERVED_SESSION_BRIEF_LIMITS.blockerChars);
    if (formatted && !blockers.includes(formatted)) {
      blockers.push(formatted);
      const redactedOptions = options
        ?.map((option) => redactAndClip(option, 120))
        .filter((option): option is string => Boolean(option));
      blockerDetails.push({ kind, text: formatted, ...(redactedOptions?.length ? { options: redactedOptions } : {}) });
    }
  };

  const pendingApprovalActions = [...openActions.values()].filter((action) => action.awaitingApproval);
  const pendingQuestions = [...openQuestions.values()].filter((q) => q.awaitingAnswer);
  const externalAsk = transcript.attention?.kind === "ask" || transcript.status === "waiting";

  for (const q of pendingQuestions) {
    pushBlocker(`Awaiting answer (${q.tool}): ${q.question}`, "question");
  }
  for (const act of pendingApprovalActions) {
    const detail = act.target && act.approvalDescription && act.approvalDescription !== act.target
      ? `${act.target} — ${act.approvalDescription}`
      : (act.target ?? act.approvalDescription);
    pushBlocker(`Awaiting approval for ${act.tool}${detail ? `: ${detail}` : ""}`, "approval");
  }
  if (externalAsk && pendingQuestions.length === 0 && pendingApprovalActions.length === 0) {
    const pending = transcript.attention?.pending;
    if (pending) {
      const detail = pending.subject ?? pending.detail;
      pushBlocker(`Awaiting approval for ${pending.tool}${detail ? `: ${detail}` : ""}`, "approval");
    } else {
      pushBlocker(transcript.waitingFor ?? transcript.attention?.reason ?? "Waiting for operator approval", "approval");
    }
  }

  const runningActions = [...openActions.values()].filter((act) => !act.awaitingApproval);
  const newestOpenAction = runningActions.at(-1) ?? null;
  const openActionFresh = newestOpenAction !== null
    && (lastActivityAt === null || (nowMs - lastActivityAt) < SESSION_BRIEF_OPEN_ACTION_WINDOW_MS);

  let state: ObservedSessionActivityState;
  let activeTool: string | null = null;
  let changesAt: number | null = null;

  if (totalParsedLines === 0 && !externalAsk) {
    state = "unknown";
  } else if (pendingQuestions.length > 0 || pendingApprovalActions.length > 0 || externalAsk) {
    state = "waiting_for_approval";
    activeTool = pendingApprovalActions.at(-1)?.tool
      ?? pendingQuestions.at(-1)?.tool
      ?? (transcript.attention?.pending?.tool ? redactAndClip(transcript.attention.pending.tool, 64) : null)
      ?? newestOpenAction?.tool
      ?? null;
  } else if (openActionFresh) {
    state = "working";
    activeTool = newestOpenAction.tool;
    changesAt = lastActivityAt === null ? null : lastActivityAt + SESSION_BRIEF_OPEN_ACTION_WINDOW_MS;
  } else if (lastFatalErrorText !== null || lastStepFailed) {
    state = "errored";
    if (lastFatalErrorText) {
      pushBlocker(lastFatalErrorText, "error");
    }
    const lastFailedAction = [...actions].reverse().find((act) => act.status === "failed");
    if (lastFailedAction) {
      const exitSuffix = lastFailedAction.exitCode != null ? ` (exit ${lastFailedAction.exitCode})` : "";
      const targetSuffix = lastFailedAction.target ? `: ${lastFailedAction.target}` : "";
      pushBlocker(`Failed ${lastFailedAction.tool}${exitSuffix}${targetSuffix}`, "failure");
    }
  } else if (turnOpen && lastActivityAt !== null && (nowMs - lastActivityAt) < SESSION_BRIEF_ACTIVE_WINDOW_MS) {
    state = "working";
    changesAt = lastActivityAt + SESSION_BRIEF_ACTIVE_WINDOW_MS;
  } else {
    state = "idle";
  }

  // A finished turn whose final reply asks the operator something, offers a
  // choice, or names a blocker. The state stays `idle` (the turn did end, and
  // `--until idle` watchers rely on that); the ask is lifted into `blockers`.
  let endOfTurnAsk: EndOfTurnAsk | null = null;
  if (state === "idle" && !turnOpen) {
    endOfTurnAsk = detectEndOfTurnAsk(finalReplyRaw && redactSessionText(finalReplyRaw));
    if (endOfTurnAsk) {
      for (const line of formatEndOfTurnAsk(endOfTurnAsk)) {
        pushBlocker(line, endOfTurnAsk.kind, endOfTurnAsk.kind === "choice" ? endOfTurnAsk.options : undefined);
      }
    }
  }

  // Also surface recent failed actions as blockers when the latest action in the turn failed.
  if (state !== "errored") {
    const trailingAction = actions.at(-1);
    if (trailingAction?.status === "failed") {
      const exitSuffix = trailingAction.exitCode != null ? ` (exit ${trailingAction.exitCode})` : "";
      const targetSuffix = trailingAction.target ? `: ${trailingAction.target}` : "";
      pushBlocker(`Failed ${trailingAction.tool}${exitSuffix}${targetSuffix}`, "failure");
    }
  }

  const recentActions: ObservedSessionActionSummary[] = actions
    .slice(-OBSERVED_SESSION_BRIEF_LIMITS.recentActions)
    .map((act) => ({
      kind: act.kind,
      tool: act.tool,
      target: act.target,
      status: act.status,
      at: act.at,
    }));

  const touchedFiles = [...touchedMap.values()]
    .sort((a, b) => {
      if (b.touches !== a.touches) return b.touches - a.touches;
      const stateRank = (b.state === "modified" ? 1 : 0) - (a.state === "modified" ? 1 : 0);
      if (stateRank !== 0) return stateRank;
      const timeDiff = (b.lastTouchedAt ?? 0) - (a.lastTouchedAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return a.path.localeCompare(b.path);
    })
    .slice(0, OBSERVED_SESSION_BRIEF_LIMITS.touchedFiles);

  return {
    cwd,
    model,
    goal,
    latestIntent: redactAndClip(latestIntentRaw, OBSERVED_SESSION_BRIEF_LIMITS.intentChars),
    recentActions,
    touchedFiles,
    activity: {
      state,
      lastActivityAt,
      ageSeconds,
      activeTool,
    },
    blockers,
    blockerDetails,
    endOfTurnAsk,
    changesAt,
  };
}

function resolveBriefSession(inventory: ObservedSessionInventory, url: URL): ObservedSessionRead {
  const ref = url.searchParams.get("ref");
  const nodeId = url.searchParams.get("nodeId");
  const harness = url.searchParams.get("harness");
  const nativeSessionId = url.searchParams.get("nativeSessionId");

  if (ref === null) {
    return selectObservedSession(inventory, url, { allowStaleSource: true });
  }
  if (nativeSessionId !== null) {
    throw new ObservedSessionReadError(400, "mixed_session_selector");
  }
  if (!validParam(ref) || (nodeId !== null && !validParam(nodeId)) || (harness !== null && !validParam(harness))) {
    throw new ObservedSessionReadError(400, "invalid_session_selector");
  }
  if (inventory.availability === "not_scanned" || inventory.availability === "unavailable") {
    throw missingObservedSession(inventory, true);
  }

  const normalizedHarness = harness !== null ? observedHarness(harness) : null;
  const matchedRows: ObservedSessionRead[] = [];
  const candidates: Array<{ kind: string; id?: string; identity: ObservedSessionIdentity }> = [];

  for (const row of inventory.sessions) {
    if (nodeId !== null && row.identity.nodeId !== nodeId) continue;
    if (normalizedHarness !== null && row.identity.harness !== normalizedHarness) continue;
    const matchesNative = row.identity.nativeSessionId === ref;
    const matchingLink = row.links.find((link) => link.id === ref);
    if (!matchesNative && !matchingLink) continue;
    matchedRows.push(row);
    if (candidates.length < 128) {
      candidates.push(
        matchesNative
          ? { kind: "observed_session", identity: row.identity }
          : { ...matchingLink!, identity: row.identity },
      );
    }
  }

  if (matchedRows.length > 1) {
    throw new ObservedSessionReadError(409, "ambiguous_session_ref", candidates, matchedRows.length > 128);
  }
  if (matchedRows.length === 0) {
    throw missingObservedSession(inventory, true);
  }

  const target = matchedRows[0]!;
  const exactUrl = new URL("http://local/v1/observed-sessions/brief");
  exactUrl.searchParams.set("nodeId", target.identity.nodeId);
  exactUrl.searchParams.set("harness", target.identity.harness);
  exactUrl.searchParams.set("nativeSessionId", target.identity.nativeSessionId);
  return selectObservedSession(inventory, exactUrl, { allowStaleSource: true });
}

function findUniqueTranscriptForRow(
  transcripts: readonly DiscoveredTranscript[],
  row: ObservedSessionRead,
): DiscoveredTranscript {
  const matches = transcripts
    .slice(0, 2_000)
    .filter(
      (transcript) =>
        observedHarness(transcript.source) === row.identity.harness
        && transcript.sessionId === row.identity.nativeSessionId,
    );
  const distinctPaths = [...new Set(matches.map((entry) => entry.transcriptPath))];
  if (distinctPaths.length !== 1 || !matches[0]) {
    throw new SessionBriefError("session_brief_identity_unverified", 409);
  }
  return matches[0];
}

// A standalone broker has no tail subscriber to populate the discovery cache.
// Read recent Codex rollouts on demand. Do not start watchers, attach to a
// session, enumerate running processes or reconcile persisted agent state.
async function sessionDiscovery(
  deps: SessionBriefReadDeps,
  options?: { transcriptsOnly?: boolean; fullInventory?: boolean },
) {
  if (deps.readCache) return deps.readCache();
  if (options?.fullInventory) {
    return scanReadOnlyTailDiscovery("all");
  }
  const cached = getCachedTailDiscovery();
  if (cached.readStatus?.initialized) return cached;
  const recent = await CodexSource.discoverTranscripts([], "shallow", { transcriptsOnly: options?.transcriptsOnly ?? false });
  const transcripts = [...recent, ...cached.transcripts.filter(row => row.source !== "codex")];
  const sources = cached.readStatus?.sources.map(row => row.harness === "codex"
    ? { ...row, availability: "available" as const } : row) ?? [];
  return {
    ...cached, generatedAt: Date.now(), transcripts,
    totals: { ...cached.totals, transcripts: transcripts.length },
    readStatus: { initialized: true, scope: "shallow" as const, sources },
  };
}

export async function resolveBriefTranscript(
  deps: SessionBriefReadDeps,
  url: URL,
  options?: { transcriptsOnly: boolean },
) {
  const cached = await sessionDiscovery(deps, options);
  const built = buildObservedSessionInventory({ ...deps, readCache: () => cached }, 2_000);
  const inventory = deps.nameSessions ? deps.nameSessions(built) : built;
  const row = resolveBriefSession(inventory, url);
  const transcript = findUniqueTranscriptForRow(cached.transcripts, row);
  return { row, transcript };
}

/** Deterministic, read-only Live Session Brief (`GET /v1/observed-sessions/brief`). */
export function createSessionBriefRead(deps: SessionBriefReadDeps) {
  let active = 0;
  const readWorkspace = deps.readWorkspaceFootprint ?? readWorkspaceFootprint;
  const clock = deps.now ?? Date.now;

  return async (url: URL): Promise<{ status: number; body: unknown }> => {
    if (active >= MAX_CONCURRENT_BRIEF_READS) {
      return { status: 503, body: { error: "session_brief_busy", retryable: true } };
    }
    active += 1;
    try {
      for (const key of url.searchParams.keys()) {
        if (
          !["nodeId", "harness", "nativeSessionId", "ref"].includes(key)
          || url.searchParams.getAll(key).length !== 1
        ) {
          throw new ObservedSessionReadError(400, "invalid_session_query");
        }
      }

      const { row, transcript } = await resolveBriefTranscript(deps, url);
      const nowMs = clock();
      let projected: ProjectedTranscript;
      let transcriptBytes = 0;
      let headTailTruncated = false;
      if (transcript.transcriptPending) {
        const lastActivityAt = Number.isFinite(transcript.mtimeMs) && transcript.mtimeMs > 0
          ? Math.trunc(transcript.mtimeMs)
          : null;
        projected = {
          cwd: row.cwd ?? transcript.cwd ?? null,
          model: redactAndClip(transcript.model, OBSERVED_SESSION_BRIEF_LIMITS.modelChars),
          activity: {
            state: transcript.status === "waiting"
              ? "waiting_for_approval"
              : transcript.status === "busy" || transcript.status === "shell"
                ? "working"
                : "idle",
            lastActivityAt,
            ageSeconds: lastActivityAt !== null ? Math.max(0, Math.floor((nowMs - lastActivityAt) / 1_000)) : null,
            activeTool: null,
          },
          goal: null,
          latestIntent: null,
          recentActions: [],
          touchedFiles: [],
          blockers: transcript.waitingFor ? [transcript.waitingFor] : [],
          blockerDetails: transcript.waitingFor
            ? [{ kind: "question" as const, text: transcript.waitingFor }]
            : [],
          endOfTurnAsk: null,
          changesAt: null,
        };
      } else {
        const window = await readBoundedTranscriptWindow(transcript.transcriptPath);
        transcriptBytes = window.transcriptBytes;
        headTailTruncated = window.headTailTruncated;
        projected = projectTranscriptBrief({
          identity: row.identity,
          transcript,
          window,
          fallbackCwd: row.cwd,
          nowMs,
        });
      }
      const livePermissions = deps.pendingPermissionsForSession?.(row.identity.nativeSessionId) ?? [];
      const livePermissionBlockers = livePermissions.map((perm) =>
        `Waiting on permission (${perm.id}): ${redactAndClip(perm.detail ?? perm.title ?? perm.text, 160)}`,
      );
      const mergedBlockers = [
        ...livePermissionBlockers,
        ...projected.blockers.filter((b) => !livePermissionBlockers.includes(b)),
      ];
      const effectiveActivity = livePermissionBlockers.length > 0
        ? { ...projected.activity, state: "waiting_for_approval" as const }
        : projected.activity;

      deps.onActivity?.(row.identity.harness, row.identity.nativeSessionId, effectiveActivity.state);
      const workspace = await readWorkspace(projected.cwd);

      const body: ObservedSessionBrief = {
        schema: OBSERVED_SESSION_BRIEF_SCHEMA,
        identity: row.identity,
        links: row.links,
        title: redactAndClip(row.title, OBSERVED_SESSION_BRIEF_LIMITS.intentChars),
        cwd: projected.cwd,
        ...(projected.model ? { model: projected.model } : {}),
        activity: effectiveActivity,
        workspace,
        goal: projected.goal,
        latestIntent: projected.latestIntent,
        recentActions: projected.recentActions,
        touchedFiles: projected.touchedFiles,
        blockers: mergedBlockers,
        coverage: {
          transcriptBytes,
          headTailTruncated,
          gitAvailable: workspace.available,
          redacted: true,
          scannedAt: nowMs,
          ...(row.availability === "unknown" ? { sourceStale: true as const } : {}),
        },
      };
      return { status: 200, body };
    } catch (error) {
      if (error instanceof ObservedSessionReadError) return error.response();
      if (error instanceof SessionBriefError) {
        return { status: error.status, body: { error: error.code } };
      }
      return { status: 503, body: { error: "session_brief_source_unavailable" } };
    } finally {
      active -= 1;
    }
  };
}

function isWithinOrEqualPath(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function matchesProjectFilter(
  projectFilter: string,
  cwd: string | null,
  workspace: ObservedSessionWorkspaceFootprint,
  transcriptProject: string | undefined,
  touchedRepos: readonly string[] = [],
): boolean {
  const trimmed = projectFilter.trim();
  if (!trimmed) return true;

  if (isAbsolute(trimmed)) {
    const target = resolve(trimmed);
    const resolvedCwd = cwd && isAbsolute(cwd) ? resolve(cwd) : null;
    if (resolvedCwd && (isWithinOrEqualPath(resolvedCwd, target) || isWithinOrEqualPath(target, resolvedCwd))) {
      return true;
    }
    if (workspace.repoRoot && (isWithinOrEqualPath(workspace.repoRoot, target) || isWithinOrEqualPath(target, workspace.repoRoot))) {
      return true;
    }
    const targetBase = basename(target);
    if (touchedRepos.some((repo) => repo === targetBase)) return true;
    return false;
  }

  const normalized = trimmed.replace(/^\/+|\/+$/gu, "");
  if (workspace.repoName === normalized) return true;
  if (cwd && basename(cwd) === normalized) return true;
  if (transcriptProject === normalized) return true;
  if (touchedRepos.some((repo) => repo === normalized)) return true;
  if (normalized.includes("/") && cwd && isAbsolute(cwd)) {
    return resolve(cwd).endsWith(`${sep}${normalized.split("/").join(sep)}`);
  }
  return false;
}

const RADAR_PROJECTION_CACHE_MAX = 512;

type CachedRadarProjection = {
  transcript: DiscoveredTranscript;
  cwd: string | null;
  mtimeMs: number;
  sizeBytes: number;
  projected: ProjectedTranscript;
};

/** Every discovery field a projection reads, so a new prompt is seen before the file moves. */
function sameProjectionInput(left: DiscoveredTranscript, right: DiscoveredTranscript): boolean {
  if (left === right) return true;
  return left.transcriptPath === right.transcriptPath
    && left.subagentId === right.subagentId
    && left.model === right.model
    && left.lastEventAt === right.lastEventAt
    && left.status === right.status
    && left.waitingFor === right.waitingFor
    && JSON.stringify(left.attention) === JSON.stringify(right.attention);
}

/** Keep the newest entries: a read holds at most {@link RADAR_PROJECTION_CACHE_MAX}. */
function holdRadarEntry<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  if (cache.size >= RADAR_PROJECTION_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function scoreRadarQueryCandidate(
  terms: readonly string[],
  input: {
    identity: ObservedSessionIdentity;
    links: readonly { kind: string; id: string }[];
    title: string | null;
    model: string | null;
    agentNickname: string | null;
    parentSessionId: string | null;
    cwd: string | null;
    repoName: string | null;
    branch: string | null;
    goal: string | null;
    latestIntent: string | null;
    blockers: readonly string[];
    touchedFiles: readonly ObservedSessionMaterialFile[];
    attribution: SessionAttributionRecord | null;
  },
): number {
  if (terms.length === 0) return 0;
  const weightedFields: Array<[number, string]> = [
    [
      8,
      expandSearchText([
        input.identity.harness,
        input.identity.nativeSessionId,
        input.model,
        input.agentNickname,
        input.parentSessionId,
        ...input.links.map((link) => link.id),
      ]).toLowerCase(),
    ],
    [
      6,
      expandSearchText([
        input.repoName,
        input.branch,
        input.cwd,
        ...(input.attribution?.touchedRepos ?? []),
      ]).toLowerCase(),
    ],
    [
      5,
      expandSearchText([
        ...input.touchedFiles.map((file) => file.path),
        ...(input.attribution?.touchedPaths.map((file) => file.path) ?? []),
      ]).toLowerCase(),
    ],
    [
      4,
      expandSearchText([
        input.title,
        input.goal,
        input.latestIntent,
        ...input.blockers,
      ]).toLowerCase(),
    ],
    [
      2,
      expandSearchText([
        ...(input.attribution?.milestones.map((m) => m.text) ?? []),
        ...(input.attribution?.commands ?? []),
      ]).toLowerCase(),
    ],
  ];

  let rawScore = 0;
  const matchedTerms = new Set<string>();
  for (const term of terms) {
    for (const [weight, haystack] of weightedFields) {
      if (haystack.includes(term)) {
        rawScore += weight;
        matchedTerms.add(term);
      }
    }
  }
  if (matchedTerms.size === 0) return 0;
  // Require strong multi-term match when several terms are present, while rewarding full coverage.
  const coverage = matchedTerms.size / terms.length;
  return rawScore * (0.4 + 0.6 * coverage);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!);
    }
  };
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

function isRadarActiveState(state: ObservedSessionActivityState): boolean {
  return state === "working" || state === "waiting_for_approval";
}

function collectRadarFiles(
  touchedFiles: readonly ObservedSessionMaterialFile[],
  dirtyFiles: readonly string[],
): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    if (files.length >= OBSERVED_SESSION_BRIEF_LIMITS.radarFiles) return;
    const cleaned = redactAndClip(raw, OBSERVED_SESSION_BRIEF_LIMITS.targetChars);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    files.push(cleaned);
  };
  for (const file of touchedFiles) {
    if (file.state === "modified") add(file.path);
  }
  for (const file of dirtyFiles) {
    add(file);
  }
  for (const file of touchedFiles) {
    if (file.state !== "modified") add(file.path);
  }
  return files;
}

/** Deterministic, read-only Fleet Session Radar (`GET /v1/observed-sessions/radar`). */
export function createSessionRadarRead(deps: SessionBriefReadDeps) {
  let active = 0;
  const inFlight = new Map<string, Promise<{ status: number; body: unknown }>>();
  const projectionCache = new Map<string, CachedRadarProjection>();
  const attributionCache = new Map<string, SessionAttributionRecord>();
  const readWorkspace = deps.readWorkspaceFootprint ?? readRadarWorkspace;
  const clock = deps.now ?? Date.now;

  return async (url: URL): Promise<{ status: number; body: unknown }> => {
    let limit: number;
    let rawProject: string | null;
    let rawQuery: string | null;
    let rawModel: string | null;
    let activeOnly: boolean;
    let effectiveMaxAgeSeconds: number | null;
    try {
      for (const key of url.searchParams.keys()) {
        if (
          !["limit", "project", "activeOnly", "maxAgeSeconds", "all", "query", "model"].includes(key)
          || url.searchParams.getAll(key).length !== 1
        ) {
          throw new ObservedSessionReadError(400, "invalid_session_query");
        }
      }

      const rawLimit = url.searchParams.get("limit");
      limit = rawLimit === null ? RADAR_DEFAULT_LIMIT : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > RADAR_MAX_LIMIT) {
        throw new ObservedSessionReadError(400, "invalid_session_limit");
      }

      rawProject = url.searchParams.get("project");
      if (rawProject !== null && !validParam(rawProject, 4096)) {
        throw new ObservedSessionReadError(400, "invalid_session_query");
      }

      rawQuery = url.searchParams.get("query");
      if (rawQuery !== null && !validParam(rawQuery, 300)) {
        throw new ObservedSessionReadError(400, "invalid_session_query");
      }

      rawModel = url.searchParams.get("model");
      if (rawModel !== null && !validParam(rawModel, OBSERVED_SESSION_BRIEF_LIMITS.modelChars)) {
        throw new ObservedSessionReadError(400, "invalid_session_query");
      }

      const rawActiveOnly = url.searchParams.get("activeOnly");
      if (rawActiveOnly !== null && !["1", "true", "0", "false"].includes(rawActiveOnly)) {
        throw new ObservedSessionReadError(400, "invalid_session_query");
      }
      activeOnly = rawActiveOnly === "1" || rawActiveOnly === "true";

      const rawAll = url.searchParams.get("all");
      if (rawAll !== null && !["1", "true", "0", "false"].includes(rawAll)) {
        throw new ObservedSessionReadError(400, "invalid_session_query");
      }
      const includeAll = rawAll === "1" || rawAll === "true";

      const rawMaxAgeSeconds = url.searchParams.get("maxAgeSeconds");
      let explicitMaxAgeSeconds: number | null = null;
      if (rawMaxAgeSeconds !== null) {
        const parsedAge = Number(rawMaxAgeSeconds);
        if (!Number.isInteger(parsedAge) || parsedAge < 1 || parsedAge > RADAR_MAX_AGE_SECONDS_CAP) {
          throw new ObservedSessionReadError(400, "invalid_session_query");
        }
        explicitMaxAgeSeconds = parsedAge;
      }
      if (includeAll && explicitMaxAgeSeconds !== null) {
        throw new ObservedSessionReadError(400, "invalid_session_query");
      }
      const resolvedDefaultMaxAgeSeconds = deps.defaultMaxAgeSeconds
        ? deps.defaultMaxAgeSeconds()
        : RADAR_DEFAULT_MAX_AGE_SECONDS;
      effectiveMaxAgeSeconds = includeAll
        ? null
        : (explicitMaxAgeSeconds ?? resolvedDefaultMaxAgeSeconds);
    } catch (error) {
      if (error instanceof ObservedSessionReadError) {
        return { status: error.status, body: { error: error.code } };
      }
      return { status: 400, body: { error: "invalid_session_query" } };
    }

    const queryKey = JSON.stringify([limit, rawProject, rawQuery, rawModel, activeOnly, effectiveMaxAgeSeconds]);
    const existing = inFlight.get(queryKey);
    if (existing) {
      return existing;
    }
    if (active >= MAX_CONCURRENT_RADAR_READS) {
      return { status: 503, body: { error: "session_radar_busy", retryable: true } };
    }

    active += 1;
    let work!: Promise<{ status: number; body: unknown }>;
    work = Promise.resolve().then(async (): Promise<{ status: number; body: unknown }> => {
      try {
        const fullInventory = effectiveMaxAgeSeconds === null
          || effectiveMaxAgeSeconds * 1_000 > TAIL_SHALLOW_DISCOVERY_WINDOW_MS;
        const cached = await sessionDiscovery(deps, { fullInventory });
        const built = buildObservedSessionInventory({ ...deps, readCache: () => cached }, 2_000);
        const inventory = deps.nameSessions ? deps.nameSessions(built) : built;

        const liveProcessKeys = new Set<string>();
        for (const proc of cached.processes ?? []) {
          if (!proc.source) continue;
          const procSessionIds = Array.isArray(proc.nativeSessionIds) && proc.nativeSessionIds.length > 0
            ? proc.nativeSessionIds
            : proc.nativeSessionId
              ? [proc.nativeSessionId]
              : [];
          for (const nativeSessionId of procSessionIds) {
            if (!nativeSessionId) continue;
            liveProcessKeys.add(
              observedSessionKey({
                nodeId: deps.nodeId,
                harness: observedHarness(proc.source),
                nativeSessionId,
              }),
            );
          }
        }

        const transcriptByKey = new Map<string, DiscoveredTranscript>();
        for (const transcript of cached.transcripts.slice(0, 2_000)) {
          if (!transcript.sessionId || !transcript.source) continue;
          const key = observedSessionKey({
            nodeId: deps.nodeId,
            harness: observedHarness(transcript.source),
            nativeSessionId: transcript.sessionId,
          });
          if (!transcriptByKey.has(key)) {
            transcriptByKey.set(key, transcript);
          }
          if (transcript.isOpen) {
            liveProcessKeys.add(key);
          }
        }

        // The inventory is in key order and the sort is stable, so sessions with one time keep it.
        const candidatesOrdered = inventory.sessions.map((row) => {
          const sessionKey = observedSessionKey(row.identity);
          return { row, sessionKey, transcript: transcriptByKey.get(sessionKey) };
        }).sort((a, b) => (b.transcript?.mtimeMs ?? 0) - (a.transcript?.mtimeMs ?? 0));
        const candidateTruncated = candidatesOrdered.length > RADAR_MAX_CANDIDATE_SCANS;
        const candidates = candidatesOrdered.slice(0, RADAR_MAX_CANDIDATE_SCANS);

        const nowMs = clock();
        const workspaceMemo = new Map<string, Promise<ObservedSessionWorkspaceFootprint>>();
        const memoizedWorkspace = (cwd: string | null): Promise<ObservedSessionWorkspaceFootprint> => {
          if (!cwd || !isAbsolute(cwd)) return readWorkspace(cwd);
          const key = resolve(cwd);
          let promise = workspaceMemo.get(key);
          if (!promise) {
            promise = readWorkspace(key);
            workspaceMemo.set(key, promise);
          }
          return promise;
        };

        const queryTerms = rawQuery ? tokenizeQueryTerms(rawQuery) : [];
        const modelNeedle = rawModel ? rawModel.trim().toLowerCase() : null;
        const needsAttribution = Boolean(deps.attributionStore || queryTerms.length > 0 || rawProject !== null);

        type PendingRadarCandidate = {
          row: ObservedSessionRead;
          sessionKey: string;
          transcript: DiscoveredTranscript | undefined;
          /** Null when the transcript could not be read. */
          file: { mtimeMs: number; sizeBytes: number } | null;
          cwd: string | null;
          model: string | null;
          activity: ObservedSessionActivity;
          goal: string | null;
          latestIntent: string | null;
          blockers: string[];
          touchedFiles: ObservedSessionMaterialFile[];
          hasBlocker: boolean;
          workspace?: ObservedSessionWorkspaceFootprint;
          attribution: SessionAttributionRecord | null;
          queryScore: number;
        };

        const scanned = await mapWithConcurrency(candidates, RADAR_SCAN_CONCURRENCY, async ({ row, sessionKey, transcript }): Promise<PendingRadarCandidate | null> => {
          let cwd = row.cwd;
          let model: string | null = redactAndClip(transcript?.model, OBSERVED_SESSION_BRIEF_LIMITS.modelChars);
          let activity: ObservedSessionActivity = {
            state: "unknown",
            lastActivityAt: null,
            ageSeconds: null,
            activeTool: null,
          };
          let goal: string | null = null;
          let latestIntent: string | null = null;
          let blockers: string[] = [];
          let touchedFiles: ObservedSessionMaterialFile[] = [];
          let hasBlocker = false;
          let file: PendingRadarCandidate["file"] = null;

          if (transcript && !row.identityConflict && row.availability === "available") {
            if (transcript.transcriptPending) {
              const lastActivityAt = Number.isFinite(transcript.mtimeMs) && transcript.mtimeMs > 0
                ? Math.trunc(transcript.mtimeMs)
                : null;
              activity = {
                state: transcript.status === "waiting"
                  ? "waiting_for_approval"
                  : transcript.status === "busy" || transcript.status === "shell"
                    ? "working"
                    : "idle",
                lastActivityAt,
                ageSeconds: lastActivityAt !== null ? Math.max(0, Math.floor((nowMs - lastActivityAt) / 1_000)) : null,
                activeTool: null,
              };
              blockers = transcript.waitingFor ? [transcript.waitingFor] : [];
              hasBlocker = blockers.length > 0 || activity.state === "waiting_for_approval";
              deps.onActivity?.(row.identity.harness, row.identity.nativeSessionId, activity.state);
            } else {
              try {
                const fileStat = await stat(transcript.transcriptPath);
                file = { mtimeMs: Math.trunc(fileStat.mtimeMs), sizeBytes: fileStat.size };
                const cachedProj = projectionCache.get(sessionKey);
                let projected: ProjectedTranscript;
                if (
                  cachedProj
                  && cachedProj.mtimeMs === file.mtimeMs
                  && cachedProj.sizeBytes === file.sizeBytes
                  && cachedProj.cwd === row.cwd
                  && sameProjectionInput(cachedProj.transcript, transcript)
                  && (cachedProj.projected.changesAt === null || nowMs < cachedProj.projected.changesAt)
                ) {
                  const lastActivityAt = cachedProj.projected.activity.lastActivityAt;
                  projected = {
                    ...cachedProj.projected,
                    activity: {
                      ...cachedProj.projected.activity,
                      ageSeconds: lastActivityAt !== null ? Math.max(0, Math.floor((nowMs - lastActivityAt) / 1_000)) : null,
                    },
                  };
                } else {
                  const window = await readBoundedTranscriptWindow(transcript.transcriptPath);
                  projected = projectTranscriptBrief({
                    identity: row.identity,
                    transcript,
                    window,
                    fallbackCwd: row.cwd,
                    nowMs,
                  });
                  holdRadarEntry(projectionCache, sessionKey, { transcript, cwd: row.cwd, ...file, projected });
                }
                cwd = projected.cwd;
                model = projected.model ?? model;
                activity = projected.activity;
                deps.onActivity?.(row.identity.harness, row.identity.nativeSessionId, activity.state);
                goal = projected.goal;
                latestIntent = projected.latestIntent;
                blockers = projected.blockers;
                touchedFiles = projected.touchedFiles;
                hasBlocker = projected.blockers.length > 0 || projected.activity.state === "waiting_for_approval";
              } catch {
                // Unreadable or replaced transcript degrades to unknown activity without failing the fleet radar.
              }
            }
          }

          // Filter inactive/stale sessions before probing Git/workspace footprints.
          if (activeOnly && !isRadarActiveState(activity.state)) {
            return null;
          }
          if (
            effectiveMaxAgeSeconds !== null
            && !isRadarActiveState(activity.state)
            && !liveProcessKeys.has(sessionKey)
            && (activity.ageSeconds === null || activity.ageSeconds > effectiveMaxAgeSeconds)
          ) {
            return null;
          }
          if (modelNeedle && !(model ?? "").toLowerCase().includes(modelNeedle)) {
            return null;
          }

          return {
            row, sessionKey, transcript, file, cwd, model, activity, goal, latestIntent, blockers, touchedFiles, hasBlocker,
            attribution: null,
            queryScore: 0,
          };
        });
        const inWindow = scanned.filter((entry): entry is PendingRadarCandidate => entry !== null);

        // One read for every session this process has not attributed yet.
        const unattributed = needsAttribution && deps.attributionStore
          ? inWindow.filter((entry) => !attributionCache.has(entry.sessionKey)).map((entry) => entry.sessionKey)
          : [];
        let storedAttribution = new Map<string, SessionAttributionRecord>();
        try {
          if (unattributed.length > 0) storedAttribution = deps.attributionStore!.getMany(unattributed);
        } catch { /* Best-effort attribution; the transcript is read again instead. */ }

        const filteredCandidates = await mapWithConcurrency(inWindow, RADAR_SCAN_CONCURRENCY, async (candidate): Promise<PendingRadarCandidate | null> => {
          const { row, sessionKey, transcript, file, cwd, model, activity, goal, latestIntent, blockers, touchedFiles } = candidate;
          const held = attributionCache.get(sessionKey);
          let attribution: SessionAttributionRecord | null = null;

          if (
            held && file
            && held.transcriptPath === transcript?.transcriptPath
            && held.mtimeMs === file.mtimeMs
            && held.sizeBytes === file.sizeBytes
          ) {
            attribution = held;
          } else if (needsAttribution && transcript && !row.identityConflict && row.availability === "available") {
            try {
              const rawParent = transcript.parentSessionId?.trim() || null;
              const parentSessionId = rawParent && rawParent !== row.identity.nativeSessionId ? rawParent : null;
              const extracted = await extractSessionAttribution({
                sessionKey,
                nodeId: row.identity.nodeId,
                harness: row.identity.harness,
                nativeSessionId: row.identity.nativeSessionId,
                transcriptPath: transcript.transcriptPath,
                parentSessionId,
                subagentId: transcript.subagentId?.trim() || null,
                agentNickname: transcript.agentNickname ?? null,
                title: row.title,
                links: row.links,
                cwd,
                modelHint: model,
                activityState: activity.state,
                lastActivityAt: activity.lastActivityAt,
                existing: held ?? storedAttribution.get(sessionKey) ?? null,
                now: nowMs,
              });
              attribution = extracted.record;
              holdRadarEntry(attributionCache, sessionKey, attribution);
              if (deps.attributionStore && extracted.mode !== "cache_hit") {
                try { deps.attributionStore.upsert(attribution); } catch { /* Best-effort attribution sync. */ }
              }
            } catch {
              // Best-effort attribution extraction; radar stays resilient.
            }
          }

          // Only resolve workspace footprints before ranking when project or query filtering requires it.
          let workspace: ObservedSessionWorkspaceFootprint | undefined;
          if (rawProject !== null) {
            workspace = await memoizedWorkspace(cwd);
            if (!matchesProjectFilter(rawProject, cwd, workspace, transcript?.project, attribution?.touchedRepos ?? [])) {
              return null;
            }
          }

          let queryScore = 0;
          if (queryTerms.length > 0) {
            workspace = workspace ?? await memoizedWorkspace(cwd);
            const rawParent = transcript?.parentSessionId?.trim() || null;
            queryScore = scoreRadarQueryCandidate(queryTerms, {
              identity: row.identity,
              links: row.links,
              title: row.title,
              model,
              agentNickname: transcript?.agentNickname ?? null,
              parentSessionId: rawParent && rawParent !== row.identity.nativeSessionId ? rawParent : null,
              cwd,
              repoName: workspace.repoName,
              branch: workspace.branch,
              goal,
              latestIntent,
              blockers,
              touchedFiles,
              attribution,
            });
            if (queryScore <= 0) {
              return null;
            }
          }

          return { ...candidate, workspace, attribution, queryScore };
        });

        const matched = filteredCandidates
          .filter((entry): entry is PendingRadarCandidate => entry !== null)
          .sort((a, b) => {
            if (queryTerms.length > 0 && b.queryScore !== a.queryScore) {
              return b.queryScore - a.queryScore;
            }
            const activeA = isRadarActiveState(a.activity.state) ? 0 : 1;
            const activeB = isRadarActiveState(b.activity.state) ? 0 : 1;
            if (activeA !== activeB) return activeA - activeB;
            const timeA = a.activity.lastActivityAt ?? -1;
            const timeB = b.activity.lastActivityAt ?? -1;
            if (timeB !== timeA) return timeB - timeA;
            return observedSessionKey(a.row.identity).localeCompare(observedSessionKey(b.row.identity));
          });

        const page = matched.slice(0, limit);
        const readDelivery = deps.readClaudeDelivery ?? claudeRadarReader();
        const sessions = await mapWithConcurrency(page, RADAR_SCAN_CONCURRENCY, async (candidate): Promise<ObservedSessionRadarRow> => {
          const workspace = candidate.workspace ?? await memoizedWorkspace(candidate.cwd);
          const redactedTitle = redactAndClip(candidate.row.title, OBSERVED_SESSION_BRIEF_LIMITS.headlineChars);
          const headline = redactAndClip(
            candidate.latestIntent ?? candidate.goal ?? redactedTitle,
            OBSERVED_SESSION_BRIEF_LIMITS.headlineChars,
          );
          const files = collectRadarFiles(candidate.touchedFiles, workspace.dirtyFiles);
          const rawParent = candidate.transcript?.parentSessionId?.trim() || null;
          const parentSessionId = rawParent && rawParent !== candidate.row.identity.nativeSessionId ? rawParent : null;
          const subagentId = candidate.transcript?.subagentId?.trim() || null;
          const agentNickname = redactAndClip(candidate.transcript?.agentNickname, 64);

          const delivery = candidate.row.identity.harness === "claude"
            ? await readDelivery(candidate.row.identity.nativeSessionId).catch(() => undefined) : undefined;
          return {
            ...(delivery ? { delivery } : {}),
            identity: candidate.row.identity,
            links: candidate.row.links,
            title: redactedTitle,
            cwd: candidate.cwd,
            repoName: workspace.repoName,
            branch: workspace.branch,
            activity: candidate.activity,
            headline,
            changedFileCount: workspace.changedCount,
            hasBlocker: candidate.hasBlocker,
            goal: candidate.goal,
            blockers: candidate.blockers,
            files,
            ...(parentSessionId ? { parentSessionId } : {}),
            ...(subagentId ? { subagentId } : {}),
            ...(agentNickname ? { agentNickname } : {}),
            ...(candidate.model ? { model: candidate.model } : {}),
          };
        });

        const body: ObservedSessionRadar = {
          schema: OBSERVED_SESSION_RADAR_SCHEMA,
          nodeId: deps.nodeId,
          scannedAt: inventory.scannedAt,
          availability: inventory.availability,
          sources: inventory.sources,
          totalMatched: matched.length,
          truncated: inventory.coverage.truncated || candidateTruncated || matched.length > limit,
          sessions,
        };
        return { status: 200, body };
      } catch (error) {
        if (error instanceof ObservedSessionReadError) {
          return { status: error.status, body: { error: error.code } };
        }
        return { status: 503, body: { error: "session_inventory_unavailable" } };
      } finally {
        if (inFlight.get(queryKey) === work) {
          inFlight.delete(queryKey);
        }
        active -= 1;
      }
    });

    inFlight.set(queryKey, work);
    return work;
  };
}

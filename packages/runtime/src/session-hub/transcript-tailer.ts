import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";

import { projectCodexAssistantText } from "@openscout/agent-sessions/adapters/codex/host-metadata";
import { classifyHarnessPrompt, codexTaskCompleteError, promptRequestText } from "@openscout/agent-sessions";
import type { HubEventInput, HubHookHarness } from "@openscout/protocol";

import {
  CLAUDE_TRANSCRIPT_FORMAT,
  CODEX_TRANSCRIPT_FORMAT,
  usesCodexTranscriptFormat,
} from "../harness-adapter/transcript-descriptors.js";
import { extractCandidatePathsFromToolData, redactHookText } from "./hook-normalizer.js";

export interface TranscriptTailOptions {
  sessionId: string;
  harness: HubHookHarness;
  projectRoot?: string;
  now?: () => number;
  maxReadBytes?: number;
  /** Inspect redacted words and the redacted turn before harness markup was removed. */
  projectUserText?: (text: string, original: string) => string | null;
  /** A single-session grant must not follow rotation or rewind on truncation. */
  pinned?: { dev: number; ino: number; startOffset: number };
}

export interface TranscriptTailResult {
  events: HubEventInput[];
  candidatePaths: string[];
  bytesRead: number;
  nextOffset: number;
  /** Offset after the last whole line read. A reader that starts again from an offset resumes here. */
  completeOffset?: number;
}

interface CodexUserPairEntry {
  source: "response_item" | "event_msg";
  text: string;
  nativeId: string | null;
}

interface TailFileState {
  offset: number;
  inode?: number;
  partialLine: string;
  seenEventIds: Set<string>;
  codexSeenNativeUserIds: Set<string>;
  codexPendingUserPairs: CodexUserPairEntry[];
}

const DEFAULT_MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_SEEN_EVENT_IDS = 5_000;
const MAX_TEXT_CHARS = 8_192;
const MAX_SUMMARY_CHARS = 2_048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function truncateText(
  text: string, maxChars: number, project?: TranscriptTailOptions["projectUserText"], original = text,
): string {
  const redacted = redactHookText(text);
  const safe = project ? project(redacted, original === text ? redacted : redactHookText(original)) ?? "" : redacted;
  return safe.length > maxChars ? `${safe.slice(0, maxChars - 1)}…` : safe;
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function deterministicEventId(parts: readonly string[]): string {
  return `tr_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;
}

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return raw;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return raw;
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string" && block.trim()) {
      parts.push(block.trim());
    } else if (isRecord(block)) {
      const type = typeof block.type === "string" ? block.type : "";
      if (
        (type === "text" || type === "output_text" || type === "input_text" || !type)
        && typeof block.text === "string"
        && block.text.trim()
      ) {
        parts.push(block.text.trim());
      }
    }
  }
  return parts.join("\n").trim();
}

function extractSafeToolSummary(input: unknown): { filePath?: string; command?: string } {
  if (!isRecord(input)) return {};
  const rawPath =
    typeof input.file_path === "string" ? input.file_path
    : typeof input.filePath === "string" ? input.filePath
    : typeof input.path === "string" ? input.path
    : typeof input.notebook_path === "string" ? input.notebook_path
    : undefined;
  const rawCmd =
    typeof input.command === "string" ? input.command
    : typeof input.cmd === "string" ? input.cmd
    : typeof input.pattern === "string" ? input.pattern
    : typeof input.query === "string" ? input.query
    : undefined;
  const out: { filePath?: string; command?: string } = {};
  if (rawPath && rawPath.trim()) out.filePath = truncateText(rawPath.trim(), 200);
  if (rawCmd && rawCmd.trim()) out.command = truncateText(rawCmd.trim().split("\n")[0]!.trim(), 160);
  return out;
}

function parseClaudeLine(
  record: Record<string, unknown>,
  lineKey: string,
  options: TranscriptTailOptions,
  now: number,
): { events: HubEventInput[]; candidatePaths: string[] } {
  const events: HubEventInput[] = [];
  const candidatePaths: string[] = [];
  const type = typeof record.type === "string" ? record.type : "";
  const at = parseTimestamp(record.timestamp, now);
  const baseKey = typeof record.uuid === "string" && record.uuid.trim() ? record.uuid.trim() : lineKey;
  const message = isRecord(record.message) ? record.message : null;
  const turnId = typeof record.parentUuid === "string" ? record.parentUuid : null;
  const gitBranch = typeof record.gitBranch === "string" && record.gitBranch.trim() ? record.gitBranch.trim() : undefined;

  if (type === "assistant" && message) {
    const content = message.content;
    const text = extractTextFromContent(content);
    if (text) {
      events.push({
        eventId: deterministicEventId([options.sessionId, CLAUDE_TRANSCRIPT_FORMAT.eventSource, baseKey, "turn.assistant"]),
        kind: "turn.assistant",
        turnId,
        payload: {
          text: truncateText(text, MAX_TEXT_CHARS),
          ...(typeof message.id === "string" ? { messageId: message.id } : {}),
          ...(typeof message.model === "string" ? { model: message.model } : {}),
          ...(gitBranch ? { gitBranch } : {}),
        },
        at,
      });
    }

    let hasToolUse = false;
    if (Array.isArray(content)) {
      let toolIndex = 0;
      for (const block of content) {
        if (!isRecord(block) || block.type !== "tool_use") continue;
        hasToolUse = true;
        const toolName = typeof block.name === "string" ? block.name : "unknown";
        const toolUseId = typeof block.id === "string" ? block.id : `${baseKey}:tool:${toolIndex}`;
        const touched = extractCandidatePathsFromToolData(block.input, options.projectRoot);
        const toolSummary = extractSafeToolSummary(block.input);
        candidatePaths.push(...touched);
        events.push({
          eventId: deterministicEventId([options.sessionId, CLAUDE_TRANSCRIPT_FORMAT.eventSource, baseKey, "tool.start", toolUseId]),
          kind: "tool.start",
          turnId,
          payload: {
            toolName,
            toolUseId,
            ...toolSummary,
            ...(touched.length > 0 ? { candidatePaths: touched } : {}),
          },
          at,
        });
        toolIndex += 1;
      }
    }

    if (text && !hasToolUse && message.stop_reason === "end_turn") {
      events.push({
        eventId: deterministicEventId([options.sessionId, CLAUDE_TRANSCRIPT_FORMAT.eventSource, baseKey, "turn.done"]),
        kind: "turn.done",
        turnId,
        payload: { reason: "end_turn" },
        at,
      });
    }
    return { events, candidatePaths };
  }

  if (
    type === "result"
    || (type === "system" && (record.subtype === "turn_duration" || record.subtype === "stop_hook_summary"))
  ) {
    const reason = type === "system" && typeof record.subtype === "string" ? record.subtype : "result";
    events.push({
      eventId: deterministicEventId([options.sessionId, CLAUDE_TRANSCRIPT_FORMAT.eventSource, baseKey, "turn.done"]),
      kind: "turn.done",
      turnId,
      payload: { reason },
      at,
    });
    return { events, candidatePaths };
  }

  if (type === "user" && message) {
    const content = message.content;
    if (Array.isArray(content)) {
      let hasToolResult = false;
      let resultIndex = 0;
      for (const block of content) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        hasToolResult = true;
        const toolUseId = typeof block.tool_use_id === "string"
          ? block.tool_use_id
          : `${baseKey}:result:${resultIndex}`;
        const summary = extractTextFromContent(block.content);
        const touched = extractCandidatePathsFromToolData(block.content, options.projectRoot);
        candidatePaths.push(...touched);
        events.push({
          eventId: deterministicEventId([options.sessionId, CLAUDE_TRANSCRIPT_FORMAT.eventSource, baseKey, "tool.end", toolUseId]),
          kind: "tool.end",
          turnId,
          payload: {
            toolUseId,
            ok: block.is_error !== true,
            ...(summary ? { outputSummary: truncateText(summary, MAX_SUMMARY_CHARS) } : {}),
            ...(touched.length > 0 ? { touchedPaths: touched } : {}),
          },
          at,
        });
        resultIndex += 1;
      }
      if (hasToolResult) return { events, candidatePaths };
    }
    const raw = extractTextFromContent(content);
    // Share reads pass a file pin; the live hub tail does not. Both are
    // user-facing, so Claude Code's wrappers come out of either one.
    const classified = classifyHarnessPrompt(options.harness, raw, { meta: record.isMeta === true });
    const text = !classified ? raw : options.pinned ? classified.words : promptRequestText(classified);
    if (text && !classified?.harnessOnly) {
      events.push({
        eventId: deterministicEventId([options.sessionId, CLAUDE_TRANSCRIPT_FORMAT.eventSource, baseKey, "turn.user"]),
        kind: "turn.user",
        turnId,
        payload: {
          text: truncateText(text, MAX_TEXT_CHARS, options.projectUserText, raw),
          ...(gitBranch ? { gitBranch } : {}),
        },
        at,
      });
    }
  }

  return { events, candidatePaths };
}

function consumeCodexUserMessage(
  state: TailFileState,
  source: "response_item" | "event_msg",
  rawText: string,
  nativeId: string | null,
): string | null {
  const classified = classifyHarnessPrompt(CODEX_TRANSCRIPT_FORMAT.promptHarness, rawText);
  if (classified?.harnessOnly) return null;
  const text = (classified?.words ?? rawText).trim();
  if (!text) return null;

  if (nativeId && state.codexSeenNativeUserIds.has(nativeId)) {
    const idx = state.codexPendingUserPairs.findIndex(
      (entry) => entry.source !== source && entry.nativeId === nativeId,
    );
    if (idx >= 0) state.codexPendingUserPairs.splice(idx, 1);
    return null;
  }

  let pairIndex = nativeId
    ? state.codexPendingUserPairs.findIndex(
        (entry) => entry.source !== source && entry.nativeId === nativeId,
      )
    : -1;
  if (pairIndex < 0) {
    pairIndex = state.codexPendingUserPairs.findIndex(
      (entry) => entry.source !== source && entry.text === text && (!nativeId || !entry.nativeId),
    );
  }
  if (pairIndex >= 0) {
    const matched = state.codexPendingUserPairs[pairIndex]!;
    state.codexPendingUserPairs.splice(pairIndex, 1);
    if (nativeId && !matched.nativeId) {
      state.codexSeenNativeUserIds.add(nativeId);
    }
    return null;
  }

  if (nativeId) state.codexSeenNativeUserIds.add(nativeId);
  state.codexPendingUserPairs.push({ source, text, nativeId });
  return text;
}

// Compaction can append pre-grant history as a fresh synthetic user message.
function syntheticRecord(record: Record<string, unknown>): boolean {
  return Boolean(record.isCompactSummary || record.isMeta || record.isSidechain ||
    record.is_compact_summary || record.is_compaction_summary ||
    record.type === "compacted" || record.type === "compaction_summary");
}

function parseCodexLine(
  record: Record<string, unknown>,
  lineKey: string,
  options: TranscriptTailOptions,
  now: number,
  state: TailFileState,
): { events: HubEventInput[]; candidatePaths: string[] } {
  const events: HubEventInput[] = [];
  const candidatePaths: string[] = [];
  const topType = typeof record.type === "string" ? record.type : "";
  const at = parseTimestamp(record.timestamp, now);
  const payload = isRecord(record.payload) ? record.payload : null;
  if (!payload) return { events, candidatePaths };

  const payloadType = typeof payload.type === "string" ? payload.type : "";
  const turnId = typeof payload.turn_id === "string" ? payload.turn_id : null;

  if (options.pinned) {
    const text = payloadType === "message" ? extractTextFromContent(payload.content) : payload.message;
    if (typeof text === "string" && /^\s*Another language model started to solve this problem and produced a summary/i.test(text)) {
      return { events, candidatePaths };
    }
  }

  if (topType === "response_item") {
    if (payloadType === "message") {
      const role = typeof payload.role === "string" ? payload.role : "";
      const raw = extractTextFromContent(payload.content);
      if (raw && role === "assistant") {
        state.codexPendingUserPairs = [];
        const { text } = projectCodexAssistantText(raw);
        if (!text) return { events, candidatePaths };
        events.push({
          eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "turn.assistant"]),
          kind: "turn.assistant",
          turnId,
          payload: { text: truncateText(text, MAX_TEXT_CHARS) },
          at,
        });
      } else if (raw && role === "user") {
        const nativeId = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : null;
        const operatorText = consumeCodexUserMessage(state, "response_item", raw, nativeId);
        if (operatorText) {
          events.push({
            eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "turn.user"]),
            kind: "turn.user",
            turnId,
            payload: { text: truncateText(operatorText, MAX_TEXT_CHARS, options.projectUserText, raw) },
            at,
          });
        }
      }
    } else if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      const toolName = typeof payload.name === "string" ? payload.name : "unknown";
      const toolUseId = typeof payload.call_id === "string" ? payload.call_id : lineKey;
      const parsedArgs = parseMaybeJson(payload.arguments ?? payload.input);
      const touched = extractCandidatePathsFromToolData(parsedArgs, options.projectRoot);
      const toolSummary = extractSafeToolSummary(parsedArgs);
      candidatePaths.push(...touched);
      events.push({
        eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "tool.start", toolUseId]),
        kind: "tool.start",
        turnId,
        payload: {
          toolName,
          toolUseId,
          ...toolSummary,
          ...(touched.length > 0 ? { candidatePaths: touched } : {}),
        },
        at,
      });
    } else if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
      const toolUseId = typeof payload.call_id === "string" ? payload.call_id : lineKey;
      const output = typeof payload.output === "string"
        ? payload.output.trim()
        : extractTextFromContent(payload.output);
      const parsedOutput = parseMaybeJson(payload.output);
      const touched = extractCandidatePathsFromToolData(parsedOutput, options.projectRoot);
      candidatePaths.push(...touched);
      events.push({
        eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "tool.end", toolUseId]),
        kind: "tool.end",
        turnId,
        payload: {
          toolUseId,
          ok: payload.is_error !== true,
          ...(output ? { outputSummary: truncateText(output, MAX_SUMMARY_CHARS) } : {}),
          ...(touched.length > 0 ? { touchedPaths: touched } : {}),
        },
        at,
      });
    }
    return { events, candidatePaths };
  }

  if (topType === "event_msg") {
    if (payloadType === "task_started") {
      state.codexSeenNativeUserIds.clear();
      state.codexPendingUserPairs = [];
    } else if (payloadType === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
      state.codexPendingUserPairs = [];
      const { text } = projectCodexAssistantText(payload.message);
      if (!text) return { events, candidatePaths };
      events.push({
        eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "turn.assistant"]),
        kind: "turn.assistant",
        turnId,
        payload: { text: truncateText(text, MAX_TEXT_CHARS) },
        at,
      });
    } else if (payloadType === "user_message" && typeof payload.message === "string" && payload.message.trim()) {
      const nativeId = typeof payload.id === "string" && payload.id.trim()
        ? payload.id.trim()
        : typeof record.id === "string" && record.id.trim()
          ? record.id.trim()
          : null;
      const operatorText = consumeCodexUserMessage(state, "event_msg", payload.message, nativeId);
      if (operatorText) {
        events.push({
          eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "turn.user"]),
          kind: "turn.user",
          turnId,
          payload: { text: truncateText(operatorText, MAX_TEXT_CHARS, options.projectUserText, payload.message) },
          at,
        });
      }
    } else if (payloadType === "task_complete" || payloadType === "turn_aborted") {
      const error = payloadType === "task_complete" ? codexTaskCompleteError(payload) : null;
      state.codexSeenNativeUserIds.clear();
      state.codexPendingUserPairs = [];
      events.push({
        eventId: deterministicEventId([options.sessionId, CODEX_TRANSCRIPT_FORMAT.eventSource, lineKey, "turn.done"]),
        kind: "turn.done",
        turnId,
        payload: { reason: payloadType, ...(error ? { error: truncateText(error, MAX_TEXT_CHARS) } : {}) },
        at,
      });
    }
  }

  return { events, candidatePaths };
}

export class TranscriptTailer {
  private readonly states = new Map<string, TailFileState>();

  getOffset(filePath: string): number {
    return this.states.get(filePath)?.offset ?? 0;
  }

  reset(filePath?: string): void {
    if (filePath) {
      this.states.delete(filePath);
    } else {
      this.states.clear();
    }
  }

  async tail(filePath: string, options: TranscriptTailOptions): Promise<TranscriptTailResult> {
    const now = (options.now ?? Date.now)();
    const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;

    let fileStats;
    try {
      fileStats = await stat(filePath);
    } catch {
      if (options.pinned) throw new Error("Shared transcript unavailable");
      return { events: [], candidatePaths: [], bytesRead: 0, nextOffset: this.getOffset(filePath) };
    }

    if (!fileStats.isFile()) {
      if (options.pinned) throw new Error("Shared transcript unavailable");
      return { events: [], candidatePaths: [], bytesRead: 0, nextOffset: this.getOffset(filePath) };
    }

    let state = this.states.get(filePath);
    const pin = options.pinned;
    if (pin && (fileStats.dev !== pin.dev || fileStats.ino !== pin.ino || fileStats.size < (state?.offset ?? pin.startOffset))) {
      throw new Error("Shared transcript changed");
    }
    if (!state) {
      state = {
        offset: pin?.startOffset ?? 0,
        inode: fileStats.ino,
        partialLine: "",
        seenEventIds: new Set<string>(),
        codexSeenNativeUserIds: new Set<string>(),
        codexPendingUserPairs: [],
      };
      this.states.set(filePath, state);
    } else if (fileStats.size < state.offset || (state.inode !== undefined && fileStats.ino !== state.inode)) {
      // File was truncated or rotated: start from byte 0.
      state.offset = 0;
      state.inode = fileStats.ino;
      state.partialLine = "";
      state.codexSeenNativeUserIds.clear();
      state.codexPendingUserPairs = [];
    }

    if (fileStats.size === state.offset) {
      return { events: [], candidatePaths: [], bytesRead: 0, nextOffset: state.offset };
    }

    const startOffset = state.offset;
    const toRead = Math.min(fileStats.size - startOffset, maxReadBytes);
    const buffer = Buffer.allocUnsafe(toRead);

    const handle = await open(filePath, "r");
    let bytesRead = 0;
    try {
      if (pin) {
        const opened = await handle.stat();
        if (opened.dev !== pin.dev || opened.ino !== pin.ino || opened.size < startOffset) {
          throw new Error("Shared transcript changed during open");
        }
      }
      const readResult = await handle.read(buffer, 0, toRead, startOffset);
      bytesRead = readResult.bytesRead;
    } finally {
      await handle.close();
    }

    if (bytesRead <= 0) {
      return { events: [], candidatePaths: [], bytesRead: 0, nextOffset: state.offset };
    }

    state.offset = startOffset + bytesRead;
    const chunkText = state.partialLine + buffer.subarray(0, bytesRead).toString("utf8");
    const lines = chunkText.split("\n");
    state.partialLine = lines.pop() ?? "";

    const events: HubEventInput[] = [];
    const candidatePaths = new Set<string>();
    let lineCursor = startOffset;

    for (const rawLine of lines) {
      const lineBytes = Buffer.byteLength(rawLine, "utf8") + 1;
      const lineKey = `${lineCursor}:${lineBytes}`;
      lineCursor += lineBytes;

      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      if (pin) {
        if (syntheticRecord(parsed) || (isRecord(parsed.payload) && syntheticRecord(parsed.payload))) continue;
        const id = parsed.sessionId ?? parsed.session_id;
        if (id !== undefined && id !== options.sessionId) continue;
        if (parsed.type === "session_meta" && isRecord(parsed.payload) && parsed.payload.id !== options.sessionId) {
          throw new Error("Shared transcript identity mismatch");
        }
      }
      const extracted = usesCodexTranscriptFormat(options.harness)
        ? parseCodexLine(parsed, lineKey, options, now, state)
        : parseClaudeLine(parsed, lineKey, options, now);

      for (const path of extracted.candidatePaths) {
        candidatePaths.add(path);
      }
      for (const event of extracted.events) {
        if (state.seenEventIds.has(event.eventId)) continue;
        state.seenEventIds.add(event.eventId);
        if (state.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
          const first = state.seenEventIds.values().next().value;
          if (first) state.seenEventIds.delete(first);
        }
        events.push(event);
      }
    }

    return {
      events,
      candidatePaths: [...candidatePaths],
      bytesRead,
      nextOffset: state.offset,
      completeOffset: startOffset + buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1,
    };
  }
}

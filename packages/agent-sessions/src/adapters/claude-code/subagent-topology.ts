import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize, sep } from "node:path";
import type {
  ObservedHarnessAgent,
  ObservedHarnessGroup,
  ObservedHarnessRelationship,
  ObservedHarnessSourceRef,
  ObservedHarnessTask,
  ObservedHarnessTopology,
} from "../../protocol/primitives.js";
import {
  BoundedFileCache,
  extractJsonStringProperty,
  hasAnyBuffer,
  hasUnescapedToken,
  scanJsonHeaderFields,
  statFileSignature,
  runScan,
  runScanAsync,
  streamJsonlLineSteps,
} from "../jsonl-stream.js";

export type ClaudeSubagentTopologyOptions = {
  homeDir?: string;
  cwd?: string;
  claudeSessionId?: string | null;
  now?: () => Date;
  /** Local inputs selected by this scan, including empty logs. */
  onTranscript?: (path: string) => void;
  maxParentSessions?: number;
  includeUnmatchedSubagents?: boolean;
};

type ClaudeJsonEvent = Record<string, unknown>;

type ParentSessionDir = {
  sessionId: string;
  projectDir: string;
  sessionDir: string;
  parentSessionPath: string;
  subagentsDir: string;
  subagentFiles: string[];
  mtimeMs: number;
};

type ParentToolUse = {
  id: string;
  title?: string;
  prompt?: string;
};

type ParentToolResult = {
  toolUseId: string;
  isError?: boolean;
  resultPreview?: string;
};

type ParentSummary = {
  toolUses: Map<string, ParentToolUse>;
  toolResults: Map<string, ParentToolResult>;
  cwd?: string;
};

type CachedParentSummary = ParentSummary & {
  requestedToolUseIds: Set<string>;
};

type ChildTranscriptSummary = {
  eventCount: number;
  firstPrompt?: string;
  latestAssistantText?: string;
  latestEventIsCompletedAssistant: boolean;
  model?: string;
  cwd?: string;
  firstTimestamp?: string;
  latestTimestamp?: string;
};

type SubagentMeta = {
  agentType?: string;
  description?: string;
  toolUseId?: string;
};

type SubagentFileEntry = {
  agentId: string;
  transcriptPath: string;
  metaPath?: string;
  meta?: SubagentMeta;
};

type SubagentRecord = {
  agentId: string;
  topologyAgentId: string;
  taskId: string;
  transcriptPath: string;
  metaPath?: string;
  sourceRef: string;
  meta?: SubagentMeta;
  status: string;
  title: string;
  prompt?: string;
  resultPreview?: string;
  model?: string;
  cwd?: string;
  firstTimestamp?: string;
  latestTimestamp?: string;
  eventCount: number;
  parentToolUse?: ParentToolUse;
  parentResult?: ParentToolResult;
};

const TOPOLOGY_SCHEMA_VERSION = "openscout.observed-harness-topology.v1" as const;
const CLAUDE_SUBAGENT_TOPOLOGY_SOURCE = "claude-code-subagents";
const DEFAULT_MAX_PARENT_SESSIONS = 40;
const PREVIEW_LIMIT = 320;
const MAX_CACHE_ENTRIES = 256;
const PARENT_MAX_LINE_BYTES = 512 * 1024;
const CHILD_MAX_LINE_BYTES = 512 * 1024;

const BUF_KEY_CWD = Buffer.from('"cwd"');
const BUF_KEY_TIMESTAMP = Buffer.from('"timestamp"');
const BUF_KEY_MODEL = Buffer.from('"model"');
const BUF_KEY_TEXT = Buffer.from('"text"');
const BUF_KEY_CONTENT = Buffer.from('"content"');
const BUF_KEY_DESCRIPTION = Buffer.from('"description"');
const BUF_KEY_TASK = Buffer.from('"task"');
const BUF_KEY_TITLE = Buffer.from('"title"');
const BUF_KEY_NAME = Buffer.from('"name"');
const BUF_KEY_PROMPT = Buffer.from('"prompt"');
const BUF_TOOL_USE = Buffer.from('"tool_use"');
const BUF_TOOL_RESULT = Buffer.from('"tool_result"');
const BUF_TYPE_ASSISTANT = Buffer.from('"type":"assistant"');
const BUF_TYPE_ASSISTANT_SPACED = Buffer.from('"type": "assistant"');
const BUF_TYPE_TEXT = Buffer.from('"type":"text"');
const BUF_CONTENT_OBJ_ARRAY = Buffer.from('"content":[{');
const BUF_IS_ERROR_TRUE = Buffer.from('"is_error":true');
const BUF_IS_ERROR_TRUE_SPACED = Buffer.from('"is_error": true');

const CHILD_CANDIDATE_BUFFER_BYTES = 64 * 1024;

const parentSummaryCache = new BoundedFileCache<CachedParentSummary>(MAX_CACHE_ENTRIES);
const childSummaryCache = new BoundedFileCache<ChildTranscriptSummary>(MAX_CACHE_ENTRIES);
const subagentMetaCache = new BoundedFileCache<SubagentMeta | null>(MAX_CACHE_ENTRIES);

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stableSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function sourceRefId(kind: string, value: string): string {
  return `${kind}:${stableSegment(value)}`;
}

function statIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function statMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readJsonObject(path: string): Record<string, unknown> | null {
  const raw = readText(path);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tryParseJsonLine(buf: Buffer): ClaudeJsonEvent | null {
  try {
    const parsed = JSON.parse(buf.toString("utf8")) as unknown;
    return isObject(parsed) ? parsed : null;
  } catch {
    /* Claude JSONL can be tailed mid-write; ignore incomplete lines. */
    return null;
  }
}

function projectsRoot(homeDir: string): string {
  return join(homeDir, ".claude", "projects");
}

function* discoverParentSessionDirs(
  homeDir: string,
  maxParentSessions: number,
  sessionFilter?: string,
): Generator<void, ParentSessionDir[]> {
  const root = projectsRoot(homeDir);
  if (!existsSync(root) || !statIsDirectory(root)) return [];

  // A point lookup must be a single directory name, never a path.
  if (sessionFilter && !/^[a-zA-Z0-9_-]+$/u.test(sessionFilter)) return [];
  const discovered: ParentSessionDir[] = [];
  for (const projectEntry of readdirSync(root).sort()) {
    yield;
    const projectDir = join(root, projectEntry);
    if (!statIsDirectory(projectDir)) continue;

    for (const sessionEntry of sessionFilter ? [sessionFilter] : readdirSync(projectDir).sort()) {
      yield;
      const sessionDir = join(projectDir, sessionEntry);
      if (!statIsDirectory(sessionDir)) continue;
      const subagentsDir = join(sessionDir, "subagents");
      if (!statIsDirectory(subagentsDir)) continue;
      const subagentFiles = readdirSync(subagentsDir)
        .filter((entry) => /^agent-[a-zA-Z0-9]+\.jsonl$/u.test(entry))
        .sort();
      if (subagentFiles.length === 0) continue;
      const parentSessionPath = join(projectDir, `${sessionEntry}.jsonl`);
      discovered.push({
        sessionId: sessionEntry,
        projectDir,
        sessionDir,
        parentSessionPath,
        subagentsDir,
        subagentFiles,
        mtimeMs: Math.max(statMtimeMs(subagentsDir), statMtimeMs(parentSessionPath)),
      });
    }
  }

  return discovered
    .sort((left, right) => right.mtimeMs - left.mtimeMs || left.sessionDir.localeCompare(right.sessionDir))
    .slice(0, sessionFilter ? discovered.length : Math.max(1, maxParentSessions));
}

function eventContentStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(eventContentStrings);
  if (!isObject(value)) return [];
  const direct = stringValue(value.content) ?? stringValue(value.text);
  return direct ? [direct] : [];
}

function eventMessageStrings(event: ClaudeJsonEvent): string[] {
  const message = event.message;
  if (isObject(message)) return eventContentStrings(message.content);
  return eventContentStrings(event.content);
}

function oneLine(text: string, max = PREVIEW_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function resultText(content: unknown): string | undefined {
  const text = eventContentStrings(content).join("\n").trim();
  if (text) return text;
  if (isObject(content)) {
    return stringValue(content.output)
      ?? stringValue(content.result)
      ?? stringValue(content.text)
      ?? stringValue(content.content);
  }
  return undefined;
}

function messageContentBlocks(event: ClaudeJsonEvent): unknown[] {
  const message = event.message;
  const content = isObject(message) ? message.content : event.content;
  return Array.isArray(content) ? content : [];
}

function isAsyncLaunchText(text: string | undefined): boolean {
  const lower = text?.toLowerCase() ?? "";
  return lower.includes("async agent launched")
    || lower.includes("agent is working in the background")
    || lower.includes("you will be notified automatically");
}

function parentToolUseTitleFromInput(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  return stringValue(input.description)
    ?? stringValue(input.task)
    ?? stringValue(input.title)
    ?? stringValue(input.name);
}

function* readParentSummary(
  parentSessionPath: string,
  neededToolUseIds: ReadonlySet<string>,
): Generator<void, ParentSummary> {
  const sig = statFileSignature(parentSessionPath);
  if (!sig) {
    return { toolUses: new Map(), toolResults: new Map() };
  }

  const cached = parentSummaryCache.get(parentSessionPath, sig);
  if (cached) {
    let allCovered = true;
    for (const id of neededToolUseIds) {
      if (!cached.requestedToolUseIds.has(id)) {
        allCovered = false;
        break;
      }
    }
    if (allCovered) {
      return cached;
    }
  }

  const targetIds = cached
    ? new Set<string>([...cached.requestedToolUseIds, ...neededToolUseIds])
    : new Set<string>(neededToolUseIds);
  const idEntries = [...targetIds].map((id) => ({
    id,
    token: Buffer.from(JSON.stringify(id).slice(1, -1)),
  }));
  const idBuffers = idEntries.map((entry) => entry.token);

  const toolUses = new Map<string, ParentToolUse>();
  const toolResults = new Map<string, ParentToolResult>();
  let cwd: string | undefined;

  yield* streamJsonlLineSteps(
    parentSessionPath,
    {
      onLine(lineBuf) {
        if (lineBuf[0] !== 0x7b) return true;

        if (cwd === undefined) {
          const header = scanJsonHeaderFields(lineBuf, {
            maxScanBytes: 512,
            wantTimestamp: false,
            wantCwd: true,
            wantPayload: false,
          });
          cwd = stringValue(header.cwd);
        }

        if (targetIds.size === 0) {
          if (cwd === undefined && hasUnescapedToken(lineBuf, BUF_KEY_CWD)) {
            const event = tryParseJsonLine(lineBuf);
            if (event) {
              cwd ??= stringValue(event.cwd);
            }
          }
          return cwd === undefined;
        }

        const mayHaveTool = idBuffers.length <= 2
          ? (
            hasAnyBuffer(lineBuf, idBuffers)
            && (hasUnescapedToken(lineBuf, BUF_TOOL_USE) || hasUnescapedToken(lineBuf, BUF_TOOL_RESULT))
          )
          : (
            (hasUnescapedToken(lineBuf, BUF_TOOL_USE) || hasUnescapedToken(lineBuf, BUF_TOOL_RESULT))
            && hasAnyBuffer(lineBuf, idBuffers)
          );
        const mayHaveCwd = cwd === undefined && hasUnescapedToken(lineBuf, BUF_KEY_CWD);

        if (!mayHaveTool && !mayHaveCwd) {
          return true;
        }

        const event = tryParseJsonLine(lineBuf);
        if (!event) return true;

        cwd ??= stringValue(event.cwd);

        if (mayHaveTool) {
          for (const block of messageContentBlocks(event)) {
            if (!isObject(block)) continue;
            if (block.type === "tool_use") {
              const id = stringValue(block.id);
              if (!id || !targetIds.has(id)) continue;
              const input = isObject(block.input) ? block.input : undefined;
              const title = parentToolUseTitleFromInput(input);
              const prompt = stringValue(input?.prompt);
              toolUses.set(id, {
                id,
                ...(title ? { title } : {}),
                ...(prompt ? { prompt } : {}),
              });
            } else if (block.type === "tool_result") {
              const toolUseId = stringValue(block.tool_use_id);
              if (!toolUseId || !targetIds.has(toolUseId)) continue;
              const text = resultText(block.content);
              const preview = text && !isAsyncLaunchText(text) ? (oneLine(text) || undefined) : undefined;
              toolResults.set(toolUseId, {
                toolUseId,
                isError: booleanValue(block.is_error),
                ...(preview ? { resultPreview: preview } : {}),
              });
            }
          }
        }

        if (cwd !== undefined && toolUses.size === targetIds.size && toolResults.size === targetIds.size) {
          return false;
        }
        return true;
      },
      onOversizedLine(prefix, tail) {
        if (cwd === undefined) {
          const header = scanJsonHeaderFields(prefix, 2048);
          cwd = stringValue(header.cwd)
            ?? extractJsonStringProperty(prefix, BUF_KEY_CWD)
            ?? extractJsonStringProperty(tail, BUF_KEY_CWD);
        }

        if (idEntries.length === 0) {
          return cwd === undefined;
        }

        if (!hasAnyBuffer(prefix, idBuffers)) {
          return true;
        }

        const isToolResult = hasUnescapedToken(prefix, BUF_TOOL_RESULT);
        const isToolUse = hasUnescapedToken(prefix, BUF_TOOL_USE);
        for (const entry of idEntries) {
          if (prefix.indexOf(entry.token) === -1) continue;
          if (isToolResult && !toolResults.has(entry.id)) {
            const isError = hasUnescapedToken(prefix, BUF_IS_ERROR_TRUE)
              || hasUnescapedToken(prefix, BUF_IS_ERROR_TRUE_SPACED)
              || hasUnescapedToken(tail, BUF_IS_ERROR_TRUE)
              || hasUnescapedToken(tail, BUF_IS_ERROR_TRUE_SPACED);
            const rawContent = extractJsonStringProperty(prefix, BUF_KEY_CONTENT)
              ?? extractJsonStringProperty(prefix, BUF_KEY_TEXT);
            const preview = rawContent && !isAsyncLaunchText(rawContent)
              ? (oneLine(rawContent) || undefined)
              : undefined;
            toolResults.set(entry.id, {
              toolUseId: entry.id,
              ...(isError ? { isError: true } : {}),
              ...(preview ? { resultPreview: preview } : {}),
            });
          } else if (isToolUse && !toolUses.has(entry.id)) {
            const title = extractJsonStringProperty(prefix, BUF_KEY_DESCRIPTION)
              ?? extractJsonStringProperty(prefix, BUF_KEY_TASK)
              ?? extractJsonStringProperty(prefix, BUF_KEY_TITLE)
              ?? extractJsonStringProperty(prefix, BUF_KEY_NAME);
            const prompt = extractJsonStringProperty(prefix, BUF_KEY_PROMPT);
            toolUses.set(entry.id, {
              id: entry.id,
              ...(title ? { title } : {}),
              ...(prompt ? { prompt } : {}),
            });
          }
        }

        if (cwd !== undefined && toolUses.size === targetIds.size && toolResults.size === targetIds.size) {
          return false;
        }
        return true;
      },
    },
    { maxLineBytes: PARENT_MAX_LINE_BYTES },
  );

  const summary: CachedParentSummary = {
    toolUses,
    toolResults,
    cwd,
    requestedToolUseIds: targetIds,
  };
  parentSummaryCache.set(parentSessionPath, sig, summary);
  return summary;
}

function eventHasToolUse(event: ClaudeJsonEvent): boolean {
  return messageContentBlocks(event).some((block) => isObject(block) && block.type === "tool_use");
}

function eventPlainText(event: ClaudeJsonEvent): string | undefined {
  const text = eventMessageStrings(event).join("\n").trim();
  return text ? text : undefined;
}

function* scanChildTranscriptSummary(transcriptPath: string, deferAssistantParse: boolean): Generator<void, ChildTranscriptSummary> {
  let eventCount = 0;
  let firstPrompt: string | undefined;
  let latestAssistantText: string | undefined;
  let latestEventIsCompletedAssistant = false;
  let model: string | undefined;
  let cwd: string | undefined;
  let firstTimestamp: string | undefined;
  let latestTimestamp: string | undefined;

  // This buffer survives yields. Concurrent scans must never reuse its contents.
  let candidate: Buffer | undefined;
  let candidateLen = 0;
  let candidateEventIndex = -1;

  const extractLineTimestamp = (lineBuf: Buffer): string | undefined => {
    const tailView = lineBuf.length > 512 ? lineBuf.subarray(lineBuf.length - 512) : lineBuf;
    let ts = extractJsonStringProperty(tailView, BUF_KEY_TIMESTAMP);
    if (!ts && lineBuf.length > 512) {
      const headView = lineBuf.subarray(0, 512);
      ts = extractJsonStringProperty(headView, BUF_KEY_TIMESTAMP);
    }
    return ts;
  };

  yield* streamJsonlLineSteps(
    transcriptPath,
    {
      onLine(lineBuf) {
        if (lineBuf[0] !== 0x7b) return true;

        const needHead = firstPrompt === undefined || model === undefined || cwd === undefined;
        if (
          !needHead
          && lineBuf.length >= 2
          && lineBuf[lineBuf.length - 1] === 0x7d
          && (lineBuf[1] === 0x22 || lineBuf[1] === 0x7d)
        ) {
          const hasAssistant =
            hasUnescapedToken(lineBuf, BUF_TYPE_ASSISTANT)
            || hasUnescapedToken(lineBuf, BUF_TYPE_ASSISTANT_SPACED);
          if (!hasAssistant) {
            eventCount += 1;
            latestEventIsCompletedAssistant = false;
            const ts = extractLineTimestamp(lineBuf);
            if (ts) {
              firstTimestamp ??= ts;
              latestTimestamp = ts;
            }
            return true;
          }
          // Skip assistant thinking/tool_use-only steps that contain no plain text.
          const contentArrIdx = lineBuf.indexOf(BUF_CONTENT_OBJ_ARRAY);
          if (
            contentArrIdx !== -1
            && !hasUnescapedToken(lineBuf, BUF_KEY_TEXT)
            && lineBuf.indexOf(BUF_KEY_CONTENT, contentArrIdx + BUF_CONTENT_OBJ_ARRAY.length) === -1
          ) {
            eventCount += 1;
            latestEventIsCompletedAssistant = false;
            const ts = extractLineTimestamp(lineBuf);
            if (ts) {
              firstTimestamp ??= ts;
              latestTimestamp = ts;
            }
            return true;
          }
          // Defer JSON.parse of intermediate assistant text messages: only the last
          // assistant text step is needed for `latestAssistantText` and completion state.
          if (
            deferAssistantParse
            && lineBuf.length <= CHILD_CANDIDATE_BUFFER_BYTES
            && hasUnescapedToken(lineBuf, BUF_TYPE_TEXT)
          ) {
            eventCount += 1;
            candidate ??= Buffer.allocUnsafe(CHILD_CANDIDATE_BUFFER_BYTES);
            lineBuf.copy(candidate);
            candidateLen = lineBuf.length;
            candidateEventIndex = eventCount;
            latestEventIsCompletedAssistant = false;
            const ts = extractLineTimestamp(lineBuf);
            if (ts) {
              firstTimestamp ??= ts;
              latestTimestamp = ts;
            }
            return true;
          }
        }

        const event = tryParseJsonLine(lineBuf);
        if (!event) return true;

        eventCount += 1;
        cwd ??= stringValue(event.cwd);
        const ts = stringValue(event.timestamp);
        if (ts) {
          firstTimestamp ??= ts;
          latestTimestamp = ts;
        }
        if (model === undefined && isObject(event.message)) {
          model = stringValue(event.message.model);
        }
        if (firstPrompt === undefined && event.type === "user") {
          const text = eventMessageStrings(event).join("\n").trim();
          if (text) firstPrompt = oneLine(text);
        }
        if (event.type === "assistant") {
          const text = eventPlainText(event);
          if (text) {
            latestAssistantText = oneLine(text);
            candidateLen = 0;
          }
          latestEventIsCompletedAssistant = Boolean(text) && !eventHasToolUse(event);
        } else {
          latestEventIsCompletedAssistant = false;
        }
        return true;
      },
      onOversizedLine(prefix, tail) {
        if (prefix.length === 0 || prefix[0] !== 0x7b || tail.length === 0 || tail[tail.length - 1] !== 0x7d) {
          return true;
        }
        eventCount += 1;
        const header = scanJsonHeaderFields(prefix, 2048);
        cwd ??= stringValue(header.cwd)
          ?? extractJsonStringProperty(prefix, BUF_KEY_CWD)
          ?? extractJsonStringProperty(tail, BUF_KEY_CWD);
        const ts = stringValue(header.timestamp)
          ?? extractJsonStringProperty(prefix, BUF_KEY_TIMESTAMP)
          ?? extractJsonStringProperty(tail, BUF_KEY_TIMESTAMP);
        if (ts) {
          firstTimestamp ??= ts;
          latestTimestamp = ts;
        }
        if (model === undefined) {
          model = extractJsonStringProperty(prefix, BUF_KEY_MODEL)
            ?? extractJsonStringProperty(tail, BUF_KEY_MODEL);
        }
        if (header.type === "assistant") {
          const hasToolUse = hasUnescapedToken(prefix, BUF_TOOL_USE);
          const text = extractJsonStringProperty(prefix, BUF_KEY_TEXT);
          if (text) {
            latestAssistantText = oneLine(text);
            candidateLen = 0;
          }
          latestEventIsCompletedAssistant = Boolean(text) && !hasToolUse;
        } else {
          latestEventIsCompletedAssistant = false;
          if (firstPrompt === undefined && header.type === "user") {
            const text = extractJsonStringProperty(prefix, BUF_KEY_CONTENT)
              ?? extractJsonStringProperty(prefix, BUF_KEY_TEXT);
            if (text) firstPrompt = oneLine(text);
          }
        }
        return true;
      },
    },
    { maxLineBytes: CHILD_MAX_LINE_BYTES },
  );

  if (candidate && candidateLen > 0) {
    const candidateEvent = tryParseJsonLine(candidate.subarray(0, candidateLen));
    const candidateText = candidateEvent?.type === "assistant" ? eventPlainText(candidateEvent) : undefined;
    if (candidateEvent && candidateText) {
      latestAssistantText = oneLine(candidateText);
      if (candidateEventIndex === eventCount) {
        latestEventIsCompletedAssistant = !eventHasToolUse(candidateEvent);
      }
    } else if (deferAssistantParse) {
      // Rare fallback: deferred candidate had `"type":"text"` outside assistant text
      // or was invalid JSON, so re-scan without deferral to preserve exact parity.
      return yield* scanChildTranscriptSummary(transcriptPath, false);
    }
  }

  return {
    eventCount,
    latestEventIsCompletedAssistant,
    ...(firstPrompt ? { firstPrompt } : {}),
    ...(latestAssistantText ? { latestAssistantText } : {}),
    ...(model ? { model } : {}),
    ...(cwd ? { cwd } : {}),
    ...(firstTimestamp ? { firstTimestamp } : {}),
    ...(latestTimestamp ? { latestTimestamp } : {}),
  };
}

function* readChildTranscriptSummary(transcriptPath: string): Generator<void, ChildTranscriptSummary> {
  const sig = statFileSignature(transcriptPath);
  if (!sig) {
    return { eventCount: 0, latestEventIsCompletedAssistant: false };
  }

  const cached = childSummaryCache.get(transcriptPath, sig);
  if (cached) {
    return cached;
  }

  const summary = yield* scanChildTranscriptSummary(transcriptPath, true);
  childSummaryCache.set(transcriptPath, sig, summary);
  return summary;
}

function titleFromPrompt(prompt: string | undefined): string | undefined {
  if (!prompt) return undefined;
  const firstSentence = prompt.split(/[.\n]/u).map((part) => part.trim()).find(Boolean);
  return firstSentence ? oneLine(firstSentence, 120) : undefined;
}

function readSubagentMetaCached(path: string): { exists: boolean; meta?: SubagentMeta } {
  const sig = statFileSignature(path);
  if (!sig) return { exists: false };

  const cached = subagentMetaCache.get(path, sig);
  if (cached !== undefined) {
    return { exists: true, ...(cached ? { meta: cached } : {}) };
  }

  const raw = readJsonObject(path);
  const meta: SubagentMeta | null = raw
    ? {
        agentType: stringValue(raw.agentType),
        description: stringValue(raw.description),
        toolUseId: stringValue(raw.toolUseId),
      }
    : null;
  subagentMetaCache.set(path, sig, meta);
  return { exists: true, ...(meta ? { meta } : {}) };
}

function statusFromChildSummary(summary: ChildTranscriptSummary, result: ParentToolResult | undefined): string {
  if (result?.isError) return "failed";
  if (summary.eventCount === 0) return "materialized";
  if (summary.latestEventIsCompletedAssistant) {
    return "completed";
  }
  return "running";
}

function* readSubagentRecord(
  parent: ParentSessionDir,
  parentSummary: ParentSummary,
  entry: SubagentFileEntry,
): Generator<void, SubagentRecord> {
  const { agentId, transcriptPath, metaPath, meta } = entry;
  const toolUseId = meta?.toolUseId;
  const parentToolUse = toolUseId ? parentSummary.toolUses.get(toolUseId) : undefined;
  const parentResult = toolUseId ? parentSummary.toolResults.get(toolUseId) : undefined;
  const summary = yield* readChildTranscriptSummary(transcriptPath);
  const prompt = parentToolUse?.prompt ?? summary.firstPrompt;
  const resultPreview = summary.latestAssistantText ?? parentResult?.resultPreview;
  const title =
    meta?.description
    ?? parentToolUse?.title
    ?? titleFromPrompt(prompt)
    ?? `subagent ${agentId.slice(0, 8)}`;
  const sessionSegment = stableSegment(parent.sessionId);
  const agentSegment = stableSegment(agentId);
  const topologyAgentId = `claude-subagent:${sessionSegment}:${agentSegment}`;
  const taskSegment = stableSegment(toolUseId ?? agentId);

  return {
    agentId,
    topologyAgentId,
    taskId: `claude-subagent-task:${sessionSegment}:${taskSegment}`,
    transcriptPath,
    ...(metaPath ? { metaPath } : {}),
    sourceRef: sourceRefId("claude-subagent-transcript", transcriptPath),
    ...(meta ? { meta } : {}),
    status: statusFromChildSummary(summary, parentResult),
    title,
    ...(prompt ? { prompt } : {}),
    ...(resultPreview ? { resultPreview } : {}),
    model: summary.model,
    cwd: summary.cwd,
    firstTimestamp: summary.firstTimestamp,
    latestTimestamp: summary.latestTimestamp,
    eventCount: summary.eventCount,
    ...(parentToolUse ? { parentToolUse } : {}),
    ...(parentResult ? { parentResult } : {}),
  };
}

function normalizePathForCompare(path: string): string {
  return normalize(path).replace(/[\\/]+$/u, "");
}

function pathContains(left: string, right: string): boolean {
  const a = normalizePathForCompare(left);
  const b = normalizePathForCompare(right);
  return a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

function parentMatchesOptions(
  parent: ParentSessionDir,
  parentSummary: ParentSummary,
  records: SubagentRecord[],
  options: ClaudeSubagentTopologyOptions,
): boolean {
  const sessionId = options.claudeSessionId?.trim();
  if (sessionId && parent.sessionId !== sessionId) return false;

  const cwd = options.cwd?.trim();
  if (!cwd || options.includeUnmatchedSubagents) return true;

  const candidates = [
    parentSummary.cwd,
    ...records.map((record) => record.cwd),
    ...records.map((record) => record.prompt),
  ].filter((value): value is string => Boolean(value));
  return candidates.some((candidate) => pathContains(candidate, cwd));
}

function appendSourceRef(
  sourceRefs: ObservedHarnessSourceRef[],
  seen: Set<string>,
  sourceRef: ObservedHarnessSourceRef,
): void {
  if (seen.has(sourceRef.id)) return;
  seen.add(sourceRef.id);
  sourceRefs.push(sourceRef);
}

function buildTopology(
  parents: Array<{ parent: ParentSessionDir; parentSummary: ParentSummary; records: SubagentRecord[] }>,
  observedAt: string,
): ObservedHarnessTopology | null {
  if (parents.length === 0) return null;

  const groups: ObservedHarnessGroup[] = [];
  const agents: ObservedHarnessAgent[] = [];
  const tasks: ObservedHarnessTask[] = [];
  const relationships: ObservedHarnessRelationship[] = [];
  const sourceRefs: ObservedHarnessSourceRef[] = [];
  const sourceRefIds = new Set<string>();

  for (const { parent, parentSummary, records } of parents) {
    const sessionSegment = stableSegment(parent.sessionId);
    const groupId = `claude-subagents:${sessionSegment}`;
    const parentSessionRefId = sourceRefId("claude-subagent-parent-session", parent.parentSessionPath);
    const leadAgentId = `claude-subagent-lead:${sessionSegment}`;
    const activeCount = records.filter((record) => record.status !== "completed" && record.status !== "failed").length;

    appendSourceRef(sourceRefs, sourceRefIds, {
      id: parentSessionRefId,
      kind: "file",
      ref: parent.parentSessionPath,
      label: `Claude parent session ${parent.sessionId}`,
    });

    groups.push({
      id: groupId,
      kind: "session",
      name: `Claude session ${parent.sessionId.slice(0, 8)} subagents`,
      sourceRef: parentSessionRefId,
      providerMeta: {
        claudeSessionId: parent.sessionId,
        parentSessionId: parent.sessionId,
        subagentCount: records.length,
        activeSubagentCount: activeCount,
      },
    });

    agents.push({
      id: leadAgentId,
      name: "Claude session lead",
      role: "lead",
      type: "parent-session",
      status: activeCount > 0 ? "running" : "completed",
      externalSessionId: parent.sessionId,
      cwd: parentSummary.cwd,
      sourceRef: parentSessionRefId,
      providerMeta: {
        claudeSessionId: parent.sessionId,
        subagentCount: records.length,
        activeSubagentCount: activeCount,
      },
    });
    relationships.push({
      id: `claude-subagent-rel:${sessionSegment}:lead-member-of`,
      kind: "member_of",
      fromId: leadAgentId,
      toId: groupId,
      sourceRef: parentSessionRefId,
    });

    for (const record of records) {
      appendSourceRef(sourceRefs, sourceRefIds, {
        id: record.sourceRef,
        kind: "file",
        ref: record.transcriptPath,
        label: `Claude subagent ${record.agentId}`,
      });
      if (record.metaPath) {
        appendSourceRef(sourceRefs, sourceRefIds, {
          id: sourceRefId("claude-subagent-meta", record.metaPath),
          kind: "file",
          ref: record.metaPath,
          label: `Claude subagent ${record.agentId} metadata`,
        });
      }

      const toolUseId = record.meta?.toolUseId ?? record.parentToolUse?.id;
      agents.push({
        id: record.topologyAgentId,
        name: record.title,
        role: "subagent",
        type: record.meta?.agentType ?? "subagent",
        status: record.status,
        externalSessionId: parent.sessionId,
        cwd: record.cwd,
        model: record.model,
        sourceRef: record.sourceRef,
        providerMeta: {
          claudeSessionId: parent.sessionId,
          claudeAgentId: record.agentId,
          claudeToolUseId: toolUseId,
          agentType: record.meta?.agentType,
          description: record.meta?.description,
          prompt: record.prompt,
          resultPreview: record.resultPreview,
          latestTimestamp: record.latestTimestamp,
          firstTimestamp: record.firstTimestamp,
          eventCount: record.eventCount,
        },
      });

      tasks.push({
        id: record.taskId,
        title: record.title,
        state: record.status,
        assigneeId: record.topologyAgentId,
        sourceRef: record.metaPath ? sourceRefId("claude-subagent-meta", record.metaPath) : record.sourceRef,
        providerMeta: {
          claudeSessionId: parent.sessionId,
          claudeAgentId: record.agentId,
          claudeToolUseId: toolUseId,
          agentType: record.meta?.agentType,
          prompt: record.prompt,
          resultPreview: record.resultPreview,
        },
      });

      relationships.push({
        id: `claude-subagent-rel:${sessionSegment}:${stableSegment(record.agentId)}:member-of`,
        kind: "member_of",
        fromId: record.topologyAgentId,
        toId: groupId,
        sourceRef: record.sourceRef,
      }, {
        id: `claude-subagent-rel:${sessionSegment}:${stableSegment(record.agentId)}:spawned`,
        kind: "spawned",
        fromId: leadAgentId,
        toId: record.topologyAgentId,
        sourceRef: record.sourceRef,
      }, {
        id: `claude-subagent-rel:${sessionSegment}:${stableSegment(record.agentId)}:assigned-to`,
        kind: "assigned_to",
        fromId: record.taskId,
        toId: record.topologyAgentId,
        sourceRef: record.sourceRef,
      });
    }
  }

  return {
    schemaVersion: TOPOLOGY_SCHEMA_VERSION,
    ownership: "harness_observed",
    source: CLAUDE_SUBAGENT_TOPOLOGY_SOURCE,
    observedAt,
    groups,
    agents,
    tasks,
    relationships,
    sourceRefs,
    limitations: [
      "Claude Code subagent transcripts are observed read-only; Scout does not own or mutate subagent state.",
      "Direct subagent completion is inferred from the child transcript's latest assistant step; parent tool_result errors are treated as launch failures.",
      "Direct subagents share the parent Claude session namespace and are not automatically Scout-addressable agents.",
    ],
  };
}

// Share discovery, ordering, caches and filtering with the synchronous API.
// Checkpoints let the broker service requests between files even when a
// single parent has hundreds of child transcripts.
function* topologySteps(options: ClaudeSubagentTopologyOptions): Generator<void, ObservedHarnessTopology | null> {
  const homeDir = options.homeDir ?? homedir();
  const maxParentSessions = options.maxParentSessions ?? DEFAULT_MAX_PARENT_SESSIONS;
  const sessionId = options.claudeSessionId?.trim();
  const dirs = yield* discoverParentSessionDirs(homeDir, maxParentSessions, sessionId);
  const parents: Parameters<typeof buildTopology>[0] = [];
  for (const parent of dirs) {
    const entries: SubagentFileEntry[] = [];
    const neededToolUseIds = new Set<string>();
    for (const file of parent.subagentFiles) {
      yield;
      const match = /^agent-([a-zA-Z0-9]+)\.jsonl$/u.exec(file);
      if (!match?.[1]) continue;
      const agentId = match[1];
      const transcriptPath = join(parent.subagentsDir, file);
      options.onTranscript?.(transcriptPath);
      const metaPathCandidate = join(parent.subagentsDir, `agent-${agentId}.meta.json`);
      const metaResult = readSubagentMetaCached(metaPathCandidate);
      if (metaResult.meta?.toolUseId) {
        neededToolUseIds.add(metaResult.meta.toolUseId);
      }
      entries.push({
        agentId,
        transcriptPath,
        ...(metaResult.exists ? { metaPath: metaPathCandidate } : {}),
        ...(metaResult.meta ? { meta: metaResult.meta } : {}),
      });
    }
    yield;
    options.onTranscript?.(parent.parentSessionPath);
    const parentSummary = yield* readParentSummary(parent.parentSessionPath, neededToolUseIds);
    const records: SubagentRecord[] = [];
    for (const entry of entries) {
      yield;
      records.push(yield* readSubagentRecord(parent, parentSummary, entry));
    }
    if (records.length > 0 && parentMatchesOptions(parent, parentSummary, records, options)) {
      parents.push({ parent, parentSummary, records });
    }
  }
  yield;
  return buildTopology(parents, (options.now ?? (() => new Date()))().toISOString());
}

export function readClaudeSubagentTopology(
  options: ClaudeSubagentTopologyOptions = {},
): ObservedHarnessTopology | null {
  return runScan(topologySteps(options));
}

export async function readClaudeSubagentTopologyAsync(
  options: ClaudeSubagentTopologyOptions = {},
): Promise<ObservedHarnessTopology | null> {
  return runScanAsync(topologySteps(options));
}

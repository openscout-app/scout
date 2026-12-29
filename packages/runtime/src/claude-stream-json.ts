import { isolateStdioProcessGroup, ownedStdioProcessCleanup } from "@openscout/agent-sessions/local";
import { appendBoundedLog } from "@openscout/agent-sessions/local/bounded-log";
import type { RuntimeTimer } from "./portable-types.js";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isProgressNote } from "@openscout/agent-sessions/adapters/claude-code/progress-notes";
import type {
  Action,
  ActionBlock,
  BlockState,
  QuestionBlock,
  SessionState,
  TextBlock,
  ReasoningBlock,
  TurnState,
} from "@openscout/agent-sessions";
import { withClaudeCredential } from "@openscout/agent-sessions/claude-credential";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import { buildManagedAgentEnvironment } from "./managed-agent-environment.js";
import { RequesterWaitTimeoutError } from "./requester-timeout.js";
import { resolveClaudeExecutable } from "./tool-resolution.js";
import { locateHarnessSession } from "./session-locator.js";

function claudeNativeSessionExists(nativeSessionId: string): boolean {
  return locateHarnessSession({ nativeSessionId, harness: "claude" }).ok;
}

type SessionRequestOptions = {
  agentName: string;
  sessionId: string;
  cwd: string;
  systemPrompt: string;
  captureInitialContext?: () => string | Promise<string>;
  runtimeDirectory: string;
  logsDirectory: string;
  launchArgs?: string[];
  crewRole?: string;
  /**
   * The exact Claude session this worker continues, for a session-addressed
   * endpoint. With `forkFrom`, the first launch branches that source into `id`.
   */
  nativeSession?: { id: string; forkFrom?: string };
};

/**
 * Resume arguments for a stream-json launch. The worker's own catalog wins:
 * once it has a session, the worker resumes that. Before that, an exact
 * session endpoint resumes its native session (and fails if it is gone), and a fork endpoint whose
 * session does not exist yet launches as
 * `--resume <source> --fork-session --session-id <fork>`, the same as tmux.
 */
export function claudeStreamJsonResumeArgs(
  catalogSessionId: string | null,
  nativeSession: SessionRequestOptions["nativeSession"],
  sessionExists: (nativeSessionId: string) => boolean,
): string[] {
  if (catalogSessionId) return ["--resume", catalogSessionId];
  if (!nativeSession) return [];
  const { id, forkFrom } = nativeSession;
  if (forkFrom && forkFrom !== id && !sessionExists(id)) {
    return ["--resume", forkFrom, "--fork-session", "--session-id", id];
  }
  // An exact session continues its history or fails: `--resume` on a missing
  // id errors, as tmux does, instead of starting fresh under the old id.
  return ["--resume", id];
}

function stripResumeArgs(args: readonly string[]): string[] {
  const clean: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (["--resume", "-r", "--session-id"].includes(arg)) { i += 1; continue; }
    if (["--continue", "-c", "--fork-session"].includes(arg) || /^(--resume|--session-id)=/.test(arg)) continue;
    clean.push(arg);
  }
  return clean;
}

type InvocationOptions = SessionRequestOptions & {
  prompt: string;
  timeoutMs?: number;
  onNativeSession?: (sessionId: string) => void | Promise<void>;
};

type InterruptOptions = SessionRequestOptions;

type ClaudeResult = { output: string; sessionId: string | null; usage?: Record<string, unknown> };
type ActiveTurn = {
  telemetry: Pick<ClaudeResult, "usage">;
  id: string;
  output: string[];
  onNativeSession?: (sessionId: string) => void | Promise<void>;
  resolve: (output: string) => void;
  reject: (error: Error) => void;
};

type ClaudeEvent =
  | { type: "system"; apiKeySource?: string; subtype?: string; session_id?: string; sessionId?: string }
  | { type: "assistant"; message?: { content?: Array<{ type?: string; text?: string }> }; content?: Array<{ type?: string; text?: string }> }
  | { type: "result"; usage?: Record<string, unknown>; total_cost_usd?: number; subtype?: string; result?: string; is_error?: boolean; errors?: string[]; error?: { message?: string }; message?: string }
  | { type: "error"; error?: { message?: string }; message?: string };

export type ClaudeSessionSnapshotOptions = Pick<
  SessionRequestOptions,
  "agentName" | "sessionId" | "cwd"
>;

function resolveRequesterTimeoutMs(timeoutMs: number | undefined): number | null {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs;
  }

  return null;
}

function waitForRequesterResult<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  label: string,
): Promise<T> {
  const effectiveTimeoutMs = resolveRequesterTimeoutMs(timeoutMs);
  if (effectiveTimeoutMs === null) {
    return promise;
  }

  let timer: RuntimeTimer | null = null;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RequesterWaitTimeoutError({ label, timeoutMs: effectiveTimeoutMs }));
    }, effectiveTimeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

export function resolveClaudeStreamJsonOutput(
  result: string | undefined,
  fallbackParts: string[],
): string {
  const trimmedResult = result?.trim();
  if (trimmedResult) {
    return trimmedResult;
  }
  return fallbackParts.join("").trim();
}

function claudeResultErrorMessage(event: Extract<ClaudeEvent, { type: "result" }>): string | null {
  const errors = Array.isArray(event.errors)
    ? event.errors.map((entry) => entry.trim()).filter(Boolean)
    : [];
  if (
    event.is_error === true
    || event.subtype === "error_during_execution"
    || errors.length > 0
  ) {
    return errors.join("; ")
      || event.error?.message
      || event.message
      || event.subtype
      || "Claude stream-json result reported an error";
  }

  return null;
}

function emptyClaudeOutputError(): Error {
  return new Error("Claude stream-json completed without broker-visible output.");
}

function isMissingClaudeConversationError(error: unknown): boolean {
  return errorMessage(error).toLowerCase().includes("no conversation found with session id");
}

/**
 * Why a record from a child launched to resume `nativeId` shows that it did not.
 * Claude resumes under the same ID, so another one names another conversation.
 * The shared Claude Code adapter applies the same rule.
 */
function resumeFailure(event: Record<string, unknown>, nativeId: string): string | null {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const errors = Array.isArray(event.errors) ? event.errors.map(text) : [];
  const failed = event.type === "error"
    || (event.type === "result" && (event.is_error === true || event.subtype === "error_during_execution" || errors.length > 0));
  const reported = failed
    ? [...errors, text(event.result), text((event.error as { message?: unknown } | undefined)?.message), text(event.message)]
      .filter(Boolean).join("; ")
    : "";
  if (isMissingClaudeConversationError(reported)) {
    return `conversation ${nativeId} cannot be resumed: Claude no longer has it`;
  }
  const named = namedConversation(event);
  if (!named || named === nativeId) return null;
  return `conversation ${nativeId} cannot be resumed: Claude opened conversation ${named} instead${reported ? ` and reported "${reported}"` : ""}`;
}

/** The conversation a record belongs to. Other system records can precede the resume. */
function namedConversation(event: Record<string, unknown>): string | null {
  if (event.type === "system" && event.subtype !== "init") return null;
  const id = event.session_id ?? event.sessionId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function interruptedConversationError(agentName: string, reason: string, promptWasSent = false): Error {
  return new Error(
    `Claude cannot go on with this session. Its last turn was stopped, and ${reason}. ${promptWasSent
      ? "This prompt was sent to the new Claude process, which may have acted on it without that context, so check before sending it again."
      : "No prompt was sent, because it would have run without that context."} `
    + `Start a new session, or for an agent card run \`scout down ${agentName}\` and ask again, with the context the prompt needs.`,
  );
}

function sessionKey(options: SessionRequestOptions): string {
  return `${options.agentName}:${options.sessionId}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  const trimmed = value?.trim();
  if (!trimmed) {
    return {};
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

/* ── Session catalog ── */

export type SessionCatalogEntry = {
  id: string;
  startedAt: number;
  endedAt?: number;
  cwd: string;
  harness?: string;
  transport?: string;
  model?: string | null;
  reasoningEffort?: string | null;
};

export type SessionCatalog = {
  activeSessionId: string | null;
  sessions: SessionCatalogEntry[];
  /** By Scout session ID: sessions of one agent name share a catalog. */
  interrupted?: Record<string, InterruptedConversation>;
};

/**
 * A conversation cut off mid-turn. Its Scout session may only go on with that
 * same conversation, so a new process resumes it or refuses the prompt. Kept on
 * disk because the next prompt can come through a new session object, and a
 * reset can come from another process. A reset or a completed resume clears it.
 */
type InterruptedConversation = {
  /** Claude's ID for it, or null when Claude had not named it yet. */
  nativeId: string | null;
  /** False when it was never saved, or a resume found it gone. */
  resumable: boolean;
};

/** Interruptions the catalog could not record, by session key. */
const unrecordedInterruptions = new Map<string, InterruptedConversation>();

const SESSION_CATALOG_FILENAME = "session-catalog.json";
const SESSION_CATALOG_MAX_ENTRIES = 64;

export function readSessionCatalogSync(runtimeDirectory: string): SessionCatalog {
  const catalogPath = join(runtimeDirectory, SESSION_CATALOG_FILENAME);
  try {
    if (!existsSync(catalogPath)) {
      const legacyPath = join(runtimeDirectory, "claude-session-id.txt");
      if (existsSync(legacyPath)) {
        const legacyId = readFileSync(legacyPath, "utf8").trim();
        if (legacyId) {
          return {
            activeSessionId: legacyId,
            sessions: [{ id: legacyId, startedAt: Date.now(), cwd: "" }],
          };
        }
      }
      return { activeSessionId: null, sessions: [] };
    }
    const raw = readFileSync(catalogPath, "utf8").trim();
    if (!raw) return { activeSessionId: null, sessions: [] };
    const parsed = JSON.parse(raw) as SessionCatalog;
    return {
      activeSessionId: parsed.activeSessionId ?? null,
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      ...(parsed.interrupted ? { interrupted: parsed.interrupted } : {}),
    };
  } catch {
    return { activeSessionId: null, sessions: [] };
  }
}

// Catalog read-modify-write cycles are serialized per runtime directory so a
// reset can never be overtaken by an earlier init record, and shutdown can
// drain pending writes before callers tear the directory down.
const sessionCatalogWriteTails = new Map<string, Promise<void>>();

async function drainSessionCatalogWrites(runtimeDirectory: string): Promise<void> {
  let tail = sessionCatalogWriteTails.get(runtimeDirectory);
  while (tail) {
    await tail;
    const next = sessionCatalogWriteTails.get(runtimeDirectory);
    tail = next === tail ? undefined : next;
  }
}

async function readSessionCatalog(runtimeDirectory: string): Promise<SessionCatalog> {
  await drainSessionCatalogWrites(runtimeDirectory);
  return readSessionCatalogSync(runtimeDirectory);
}

async function writeSessionCatalogAtomic(runtimeDirectory: string, catalog: SessionCatalog): Promise<void> {
  const catalogPath = join(runtimeDirectory, SESSION_CATALOG_FILENAME);
  const tempPath = `${catalogPath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(runtimeDirectory, { recursive: true });
  try {
    await writeFile(tempPath, JSON.stringify(catalog, null, 2) + "\n");
    await rename(tempPath, catalogPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

// Without reportError the failure rejects the returned promise. With it, the
// report runs inside the queue so drains also cover the error reporting.
function updateSessionCatalog(
  runtimeDirectory: string,
  mutate: (catalog: SessionCatalog) => SessionCatalog,
  reportError?: (error: unknown) => Promise<void>,
): Promise<void> {
  const previous = sessionCatalogWriteTails.get(runtimeDirectory) ?? Promise.resolve();
  const write = previous.then(() =>
    writeSessionCatalogAtomic(runtimeDirectory, mutate(readSessionCatalogSync(runtimeDirectory))),
  );
  const operation = reportError ? write.catch(reportError) : write;
  const tail = operation.then(() => undefined, () => undefined);
  sessionCatalogWriteTails.set(runtimeDirectory, tail);
  void tail.then(() => {
    if (sessionCatalogWriteTails.get(runtimeDirectory) === tail) {
      sessionCatalogWriteTails.delete(runtimeDirectory);
    }
  });
  return operation;
}

function withInterrupted(
  { interrupted, ...catalog }: SessionCatalog,
  scoutSessionId: string,
  conversation: InterruptedConversation | null,
): SessionCatalog {
  const { [scoutSessionId]: _replaced, ...others } = interrupted ?? {};
  const next = conversation ? { ...others, [scoutSessionId]: conversation } : others;
  return Object.keys(next).length > 0 ? { ...catalog, interrupted: next } : catalog;
}

function resetCatalogSession(runtimeDirectory: string, options: SessionRequestOptions): Promise<void> {
  return updateSessionCatalog(runtimeDirectory, (catalog) => {
    unrecordedInterruptions.delete(sessionKey(options));
    return { ...withInterrupted(catalog, options.sessionId, null), activeSessionId: null };
  });
}

function catalogRecordSession(
  catalog: SessionCatalog,
  sessionId: string,
  cwd: string,
): SessionCatalog {
  const now = Date.now();

  const sessions = catalog.sessions.map((s) =>
    s.id === catalog.activeSessionId && !s.endedAt
      ? { ...s, endedAt: now }
      : s,
  );

  if (!sessions.some((s) => s.id === sessionId)) {
    sessions.push({ id: sessionId, startedAt: now, cwd });
  }

  while (sessions.length > SESSION_CATALOG_MAX_ENTRIES) {
    sessions.shift();
  }

  return { ...catalog, activeSessionId: sessionId, sessions };
}

function appendActionOutput(blockState: BlockState | undefined, output: string): void {
  if (!blockState || blockState.block.type !== "action" || !output) {
    return;
  }

  const actionBlock = blockState.block as ActionBlock;
  actionBlock.action.output += output;
}

function updateBlockCompletion(blockState: BlockState | undefined, completed: boolean): void {
  if (!blockState) {
    return;
  }

  blockState.status = completed ? "completed" : "streaming";
  blockState.block.status = completed ? "completed" : "streaming";
}

function parseQuestionAnswer(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => typeof entry === "string" ? entry.trim() : String(entry).trim())
      .filter(Boolean);
  }

  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  if (value == null) {
    return [];
  }

  return [String(value)];
}

function isClaudeSessionGlobalEvent(event: Record<string, unknown>): boolean {
  return event.type === "system" && event.subtype === "init";
}

function stringifyToolResultContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => stringifyToolResultContent(entry)).filter(Boolean).join("\n");
  }

  if (value == null) {
    return "";
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function buildClaudeAction(toolName: string, toolUseId: string, input: Record<string, unknown>): Action {
  if (toolName === "Edit" || toolName === "Write" || toolName === "MultiEdit") {
    return {
      kind: "file_change",
      path: typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : "",
      diff: "",
      status: "running",
      output: "",
    };
  }

  if (toolName === "Bash") {
    return {
      kind: "command",
      command: typeof input.command === "string" ? input.command : "",
      status: "running",
      output: "",
    };
  }

  if (toolName === "Agent") {
    return {
      kind: "subagent",
      agentId: toolUseId,
      agentName: typeof input.description === "string" ? input.description : undefined,
      prompt: typeof input.prompt === "string" ? input.prompt : undefined,
      status: "running",
      output: "",
    };
  }

  return {
    kind: "tool_call",
    toolName,
    toolCallId: toolUseId,
    input,
    status: "running",
    output: "",
  };
}

export function buildClaudeStreamJsonSessionSnapshot(
  raw: string,
  options: ClaudeSessionSnapshotOptions,
  targetClaudeSessionId?: string | null,
): SessionState | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let resolvedSessionId = targetClaudeSessionId?.trim() || null;
  if (!resolvedSessionId) {
    for (const line of lines) {
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        const nextSessionId = typeof event.session_id === "string"
          ? event.session_id
          : typeof event.sessionId === "string"
            ? event.sessionId
            : null;
        if (event.type === "system" && event.subtype === "init" && nextSessionId) {
          resolvedSessionId = nextSessionId;
        } else if (!resolvedSessionId && nextSessionId) {
          resolvedSessionId = nextSessionId;
        }
      } catch {
        // Ignore malformed history lines in snapshot mode.
      }
    }
  }

  const snapshot: SessionState = {
    session: {
      id: options.sessionId,
      name: options.agentName,
      adapterType: "claude_stream_json",
      status: "idle",
      cwd: options.cwd,
      providerMeta: resolvedSessionId ? { transportSessionId: resolvedSessionId } : undefined,
    },
    turns: [],
  };

  type PendingToolBlock = {
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
    inputJson: string;
    blockIndex: number;
  };

  let currentTurn: (TurnState & { nextBlockIndex: number; nextMessageIndex: number }) | null = null;
  const blockById = new Map<string, BlockState>();
  let messageModel: string | undefined;
  let activeContentBlocks = new Map<number, BlockState>();
  let pendingToolBlocks = new Map<number, PendingToolBlock>();

  const startTurn = () => {
    const turn: TurnState & { nextBlockIndex: number; nextMessageIndex: number } = {
      id: `${options.sessionId}:turn:${snapshot.turns.length + 1}`,
      status: "streaming",
      blocks: [],
      startedAt: Date.now(),
      nextBlockIndex: 0,
      nextMessageIndex: 0,
    };
    snapshot.turns.push(turn);
    snapshot.currentTurnId = turn.id;
    currentTurn = turn;
    activeContentBlocks = new Map();
    pendingToolBlocks = new Map();
    snapshot.session.status = "active";
    return turn;
  };

  const ensureTurn = () => currentTurn ?? startTurn();

  const startTextualBlock = (type: "text" | "reasoning", index: number, initialText = ""): BlockState => {
    const turn = ensureTurn();
    const blockId = `${turn.id}:m${turn.nextMessageIndex}:i${index}`;
    const block = type === "text"
      ? {
          id: blockId,
          turnId: turn.id,
          index: turn.nextBlockIndex++,
          type: "text",
          text: initialText,
          status: "streaming",
        } satisfies TextBlock
      : {
          id: blockId,
          turnId: turn.id,
          index: turn.nextBlockIndex++,
          type: "reasoning",
          text: initialText,
          status: "streaming",
        } satisfies ReasoningBlock;
    const blockState: BlockState = {
      block,
      status: "streaming",
    };
    turn.blocks.push(blockState);
    blockById.set(blockId, blockState);
    activeContentBlocks.set(index, blockState);
    return blockState;
  };

  const finalizeCurrentTurn = (status: TurnState["status"]) => {
    if (!currentTurn) {
      return;
    }

    for (const blockState of activeContentBlocks.values()) {
      updateBlockCompletion(blockState, true);
    }
    activeContentBlocks.clear();

    currentTurn.status = status;
    currentTurn.endedAt = Date.now();
    currentTurn = null;
    snapshot.currentTurnId = undefined;
    snapshot.session.status = status === "error" ? "error" : "idle";
  };

  for (const line of lines) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const eventSessionId = typeof event.session_id === "string"
      ? event.session_id
      : typeof event.sessionId === "string"
        ? event.sessionId
        : null;
    if (resolvedSessionId) {
      if (eventSessionId && eventSessionId !== resolvedSessionId) {
        continue;
      }
      if (!eventSessionId && !isClaudeSessionGlobalEvent(event)) {
        continue;
      }
    }

    if (event.type === "system" && event.subtype === "init") {
      if (typeof event.model === "string" && event.model.trim()) {
        snapshot.session.model = event.model;
      }
      const observedEffort = typeof event.effort === "string"
        ? event.effort
        : typeof event.reasoning_effort === "string"
          ? event.reasoning_effort
          : typeof event.thinking_level === "string"
            ? event.thinking_level
            : null;
      if (observedEffort?.trim()) {
        snapshot.session.reasoningEffort = observedEffort.trim();
      }
      if (typeof event.cwd === "string" && event.cwd.trim()) {
        snapshot.session.cwd = event.cwd;
      }
      snapshot.session.status = currentTurn ? "active" : "idle";
      continue;
    }

    if (event.type === "stream_event") {
      const streamEvent = event.event as Record<string, unknown> | undefined;
      const streamEventType = typeof streamEvent?.type === "string" ? streamEvent.type : "";

      if (streamEventType === "message_start") {
        const turn = ensureTurn();
        const model = (streamEvent?.message as Record<string, unknown> | undefined)?.model;
        if (typeof model === "string" && model.trim()) messageModel = model;
        turn.nextMessageIndex += 1;
        activeContentBlocks.clear();
        pendingToolBlocks.clear();
        snapshot.session.status = "active";
        continue;
      }

      if (streamEventType === "content_block_start") {
        const turn = ensureTurn();
        const blockIndex = typeof streamEvent?.index === "number" ? streamEvent.index : 0;
        const contentBlock = streamEvent?.content_block as Record<string, unknown> | undefined;
        const contentType = typeof contentBlock?.type === "string" ? contentBlock.type : "";

        if (contentType === "thinking") {
          startTextualBlock("reasoning", blockIndex, typeof contentBlock?.thinking === "string" ? contentBlock.thinking : "");
        } else if (contentType === "text") {
          startTextualBlock("text", blockIndex, typeof contentBlock?.text === "string" ? contentBlock.text : "");
        } else if (contentType === "tool_use") {
          pendingToolBlocks.set(blockIndex, {
            toolUseId: typeof contentBlock?.id === "string" ? contentBlock.id : `${turn.id}:tool:${blockIndex}`,
            toolName: typeof contentBlock?.name === "string" ? contentBlock.name : "unknown",
            input: contentBlock?.input && typeof contentBlock.input === "object" && !Array.isArray(contentBlock.input)
              ? contentBlock.input as Record<string, unknown>
              : {},
            inputJson: "",
            blockIndex: turn.nextBlockIndex++,
          });
        }
        continue;
      }

      if (streamEventType === "content_block_delta") {
        const blockIndex = typeof streamEvent?.index === "number" ? streamEvent.index : 0;
        const delta = streamEvent?.delta as Record<string, unknown> | undefined;
        const deltaType = typeof delta?.type === "string" ? delta.type : "";

        if (deltaType === "text_delta") {
          const blockState = activeContentBlocks.get(blockIndex);
          if (blockState?.block.type === "text" && typeof delta?.text === "string") {
            (blockState.block as TextBlock).text += delta.text;
          }
          continue;
        }

        if (deltaType === "thinking_delta") {
          const blockState = activeContentBlocks.get(blockIndex);
          if (blockState && typeof delta?.thinking === "string") {
            const block = blockState.block as TextBlock | ReasoningBlock;
            // a thinking block opens empty; once it has text it may be a note to the reader
            if (block.type === "reasoning" && !block.text && isProgressNote(messageModel ?? snapshot.session.model, delta.thinking)) {
              blockState.block = { ...block, type: "text", text: delta.thinking };
            } else {
              block.text += delta.thinking;
            }
          }
          continue;
        }

        if (deltaType === "input_json_delta") {
          const pending = pendingToolBlocks.get(blockIndex);
          if (pending && typeof delta?.partial_json === "string") {
            pending.inputJson += delta.partial_json;
          }
        }
        continue;
      }

      if (streamEventType === "content_block_stop") {
        const blockIndex = typeof streamEvent?.index === "number" ? streamEvent.index : 0;
        const blockState = activeContentBlocks.get(blockIndex);
        if (blockState) {
          updateBlockCompletion(blockState, true);
          activeContentBlocks.delete(blockIndex);
          continue;
        }

        const pendingTool = pendingToolBlocks.get(blockIndex);
        if (!pendingTool) {
          continue;
        }

        const turn = ensureTurn();
        const parsedInput = {
          ...pendingTool.input,
          ...parseJsonObject(pendingTool.inputJson),
        };

        if (pendingTool.toolName === "AskUserQuestion") {
          const questions = Array.isArray(parsedInput.questions)
            ? parsedInput.questions as Array<Record<string, unknown>>
            : [];
          const firstQuestion = questions[0] ?? {};
          const block: QuestionBlock = {
            id: pendingTool.toolUseId,
            turnId: turn.id,
            index: pendingTool.blockIndex,
            type: "question",
            header: typeof firstQuestion.header === "string" ? firstQuestion.header : undefined,
            question: typeof firstQuestion.question === "string" ? firstQuestion.question : "",
            options: Array.isArray(firstQuestion.options)
              ? firstQuestion.options.map((option) => {
                  if (typeof option === "string") {
                    return { label: option };
                  }

                  const optionRecord = option as Record<string, unknown>;
                  return {
                    label: typeof optionRecord.label === "string" ? optionRecord.label : String(option),
                    description: typeof optionRecord.description === "string" ? optionRecord.description : undefined,
                  };
                })
              : [],
            multiSelect: Boolean(firstQuestion.multiSelect),
            questionStatus: "awaiting_answer",
            status: "streaming",
          };
          const nextBlockState: BlockState = { block, status: "streaming" };
          turn.blocks.push(nextBlockState);
          blockById.set(block.id, nextBlockState);
        } else {
          const block: ActionBlock = {
            id: pendingTool.toolUseId,
            turnId: turn.id,
            index: pendingTool.blockIndex,
            type: "action",
            action: buildClaudeAction(pendingTool.toolName, pendingTool.toolUseId, parsedInput),
            status: "streaming",
          };
          const nextBlockState: BlockState = { block, status: "streaming" };
          turn.blocks.push(nextBlockState);
          blockById.set(block.id, nextBlockState);
        }

        pendingToolBlocks.delete(blockIndex);
      }

      continue;
    }

    if (event.type === "user") {
      const message = event.message as Record<string, unknown> | undefined;
      const content = Array.isArray(message?.content) ? message.content : [];
      for (const entry of content) {
        const result = entry as Record<string, unknown>;
        if (result.type !== "tool_result" || typeof result.tool_use_id !== "string") {
          continue;
        }

        const blockState = blockById.get(result.tool_use_id);
        if (!blockState) {
          continue;
        }

        if (blockState.block.type === "question") {
          const questionBlock = blockState.block as QuestionBlock;
          questionBlock.questionStatus = result.is_error ? "denied" : "answered";
          const answer = parseQuestionAnswer(result.content);
          questionBlock.answer = answer.length > 0 ? answer : undefined;
          updateBlockCompletion(blockState, true);
          continue;
        }

        appendActionOutput(blockState, stringifyToolResultContent(result.content));
        if (blockState.block.type === "action") {
          blockState.block.action.status = result.is_error ? "failed" : "completed";
        }
        updateBlockCompletion(blockState, true);
      }
      continue;
    }

    if (event.type === "result") {
      const permissionDenials = Array.isArray(event.permission_denials)
        ? event.permission_denials as Array<Record<string, unknown>>
        : [];
      for (const denial of permissionDenials) {
        if (denial.tool_name !== "AskUserQuestion") {
          continue;
        }

        const toolUseId = typeof denial.tool_use_id === "string" ? denial.tool_use_id : null;
        const blockState = toolUseId ? blockById.get(toolUseId) : undefined;
        if (blockState?.block.type === "question") {
          (blockState.block as QuestionBlock).questionStatus = "denied";
          updateBlockCompletion(blockState, true);
          continue;
        }

        const input = denial.tool_input && typeof denial.tool_input === "object" && !Array.isArray(denial.tool_input)
          ? denial.tool_input as Record<string, unknown>
          : {};
        const questions = Array.isArray(input.questions) ? input.questions as Array<Record<string, unknown>> : [];
        const firstQuestion = questions[0] ?? {};
        const turn = ensureTurn();
        const block: QuestionBlock = {
          id: toolUseId ?? `${turn.id}:denied:${turn.nextBlockIndex}`,
          turnId: turn.id,
          index: turn.nextBlockIndex++,
          type: "question",
          header: typeof firstQuestion.header === "string" ? firstQuestion.header : undefined,
          question: typeof firstQuestion.question === "string" ? firstQuestion.question : "",
          options: Array.isArray(firstQuestion.options)
            ? firstQuestion.options.map((option) => {
                if (typeof option === "string") {
                  return { label: option };
                }

                const optionRecord = option as Record<string, unknown>;
                return {
                  label: typeof optionRecord.label === "string" ? optionRecord.label : String(option),
                  description: typeof optionRecord.description === "string" ? optionRecord.description : undefined,
                };
              })
            : [],
          multiSelect: Boolean(firstQuestion.multiSelect),
          questionStatus: "denied",
          status: "completed",
        };
        const deniedBlock: BlockState = { block, status: "completed" };
        turn.blocks.push(deniedBlock);
        blockById.set(block.id, deniedBlock);
      }

      finalizeCurrentTurn(event.is_error ? "error" : "completed");
      continue;
    }

    if (event.type === "error") {
      finalizeCurrentTurn("error");
    }
  }

  if (!resolvedSessionId && snapshot.turns.length === 0) {
    return null;
  }

  snapshot.session.status = currentTurn ? "active" : snapshot.session.status;
  return snapshot;
}

class ClaudeStreamJsonSession {
  private readonly catalogDirectory: string;

  private readonly stdoutLogPath: string;

  private readonly stderrLogPath: string;

  private process: ChildProcessWithoutNullStreams | null = null;

  private activeTurn: ActiveTurn | null = null;

  // Claude stream-json has no steer primitive; overlapping broker asks cue here.
  private turnQueue: Promise<void> = Promise.resolve();
  private queuedOperations = 0;
  private readonly liveIncarnation = randomUUID();
  private liveRevision = 0;
  private attentionUnsafe = false;

  private starting: Promise<void> | null = null;
  private startGeneration = 0;

  private claudeSessionId: string | null = null;
  private apiKeySource?: string;

  private initialContext = "";
  /** The ID a cold start resumed. A stale one is reset and the prompt retried once. */
  private resumedSessionId: string | null = null;
  /** The interrupted conversation the current child has yet to show it resumed. */
  private resumingInterrupted: string | null = null;
  private resumeWasNamed = false;
  private savesConversation = true;

  private lastConfigSignature: string;

  constructor(private options: SessionRequestOptions) {
    this.catalogDirectory = options.runtimeDirectory;
    this.stdoutLogPath = join(options.logsDirectory, "stdout.log");
    this.stderrLogPath = join(options.logsDirectory, "stderr.log");
    this.lastConfigSignature = this.configSignature(options);
  }

  matches(options: SessionRequestOptions): boolean {
    return this.lastConfigSignature === this.configSignature(options);
  }

  update(options: SessionRequestOptions): void {
    this.options = options;
    this.lastConfigSignature = this.configSignature(options);
  }

  isAlive(): boolean {
    return Boolean(this.process && !this.process.killed && this.process.exitCode === null);
  }

  observeExisting() {
    return { state: !this.isAlive() ? "gone" : !this.claudeSessionId || this.attentionUnsafe ? "unknown"
      : this.activeTurn ? "active" : this.queuedOperations ? "unknown" : "idle",
      sessionId: this.claudeSessionId ?? undefined, turnId: this.activeTurn?.id,
      token: `${this.liveIncarnation}:${this.liveRevision}`, steer: false } as const;
  }

  submitExisting(expected: { sessionId: string; token: string }, action: "revive" | "steer", prompt: string) {
    const observed = this.observeExisting();
    if (action !== "revive" || observed.state !== "idle" || expected.sessionId !== observed.sessionId
      || expected.token !== observed.token) return { accepted: false, evidence: "native_state_changed_or_unsupported" };
    // Synchronous validation + reservation + stdin write. No invoke/ensure/retry path.
    const turn = this.startTurn(prompt);
    this.turnQueue = turn.outputPromise.then(() => undefined, () => undefined);
    return { accepted: true, evidence: "claude_stdin_written" };
  }

  async connectDeck(): Promise<void> { await this.ensureStarted(); }

  async startDeck(prompt: string, signal?: AbortSignal): Promise<{ output: Promise<string>; sessionId: string | null }> {
    await this.ensureStarted();
    signal?.throwIfAborted();
    if (this.queuedOperations || this.activeTurn) throw new Error("Claude lane already has an active or queued turn.");
    const turn = this.startTurn(prompt);
    this.turnQueue = turn.outputPromise.then(() => undefined, () => undefined);
    return { output: turn.outputPromise, sessionId: this.claudeSessionId };
  }

  async ensureOnline(): Promise<{ sessionId: string | null }> {
    if (!this.isAlive()) {
      const catalog = await readSessionCatalog(this.catalogDirectory);
      this.claudeSessionId = catalog.activeSessionId;
    }
    return {
      sessionId: this.claudeSessionId,
    };
  }

  async invoke(
    prompt: string,
    timeoutMs?: number,
    onNativeSession?: (sessionId: string) => void | Promise<void>,
  ): Promise<ClaudeResult> {
    return this.invokeWithRetry(prompt, timeoutMs, true, onNativeSession);
  }

  private async invokeWithRetry(
    prompt: string,
    timeoutMs: number | undefined,
    allowStaleResumeRetry: boolean,
    onNativeSession?: (sessionId: string) => void | Promise<void>,
  ): Promise<ClaudeResult> {
    this.queuedOperations++;
    const queuedTurn = this.turnQueue
      .catch(() => undefined)
      .then(async () => {
        await this.ensureReadyForTurn();
        return this.startTurn(prompt, onNativeSession);
      });
    this.turnQueue = queuedTurn.then(
      (turn) => turn.outputPromise.then(() => undefined, () => undefined),
      () => undefined,
    ).finally(() => { this.queuedOperations--; });

    const turn = await queuedTurn;
    let output: string;
    try {
      output = await waitForRequesterResult(turn.outputPromise, timeoutMs, this.options.agentName);
    } catch (error) {
      if (allowStaleResumeRetry && this.resumedSessionId && isMissingClaudeConversationError(error)) {
        await appendBoundedLog(
          this.stderrLogPath,
          `[openscout] Claude resume id ${this.resumedSessionId} was stale for ${this.options.agentName}; resetting and retrying once.\n`,
        ).catch(() => undefined);
        await this.shutdown({ resetSession: true });
        return this.invokeWithRetry(prompt, timeoutMs, false, onNativeSession);
      }
      throw error;
    }

    return {
      output,
      sessionId: this.claudeSessionId,
      ...turn.telemetry,
    };
  }

  private startTurn(
    prompt: string,
    onNativeSession?: (sessionId: string) => void | Promise<void>,
  ): { outputPromise: Promise<string>; telemetry: Pick<ClaudeResult, "usage"> } {
    if (!this.isAlive() || !this.process?.stdin) {
      throw new Error(`Claude stream-json session for ${this.options.agentName} is not running.`);
    }
    if (this.activeTurn) {
      throw new Error(`Claude stream-json session for ${this.options.agentName} still has an active turn after queueing.`);
    }

    const telemetry: Pick<ClaudeResult, "usage"> = {};
    const outputPromise = new Promise<string>((resolve, reject) => {
      const turn: ActiveTurn = {
        telemetry,
        id: randomUUID(),
        output: [],
        onNativeSession,
        resolve,
        reject,
      };
      this.liveRevision++;
      this.activeTurn = turn;
    });

    const payload = JSON.stringify({
      type: "user",
      session_id: this.claudeSessionId ?? "",
      message: {
        role: "user",
        content: this.initialContext + prompt,
      },
      parent_tool_use_id: null,
    }) + "\n";
    this.process.stdin.write(payload);
    this.initialContext = "";

    return {
      outputPromise, telemetry,
    };
  }

  async interrupt(): Promise<void> {
    if (this.process && !this.process.killed) {
      this.recordInterruption();
      this.process.kill("SIGINT");
    }
  }

  /** Bind this session to the conversation whose turn is being cut off. */
  private recordInterruption(): void {
    // A child already told to stop was recorded then.
    if (!this.activeTurn || this.process?.killed) return;
    // The stopped prompt must not run again in a fresh conversation either.
    this.resumedSessionId = null;
    // Stopped before Claude named it, a session still has the ID Scout gave it.
    if (!this.claudeSessionId && this.options.nativeSession) this.adoptSession(this.options.nativeSession.id);
    this.saveInterruption("record the interrupted conversation", {
      nativeId: this.claudeSessionId,
      resumable: this.savesConversation,
    });
  }

  /** Held in memory while the catalog cannot be written. */
  private saveInterruption(change: string, conversation: InterruptedConversation, onlyIfRecorded = false): void {
    const key = sessionKey(this.options);
    const { sessionId } = this.options;
    let applies = true;
    this.updateCatalog(change, (catalog) => {
      applies = !onlyIfRecorded || unrecordedInterruptions.has(key) || Boolean(catalog.interrupted?.[sessionId]);
      if (!applies) return catalog;
      unrecordedInterruptions.delete(key);
      return withInterrupted(catalog, sessionId, conversation);
    }, () => { if (applies) unrecordedInterruptions.set(key, conversation); });
  }

  /**
   * Whether this child may go on. Another conversation's ID or a missing
   * conversation ends it. The first turn to finish after Claude names the
   * conversation settles the resume. Without a name the child stays on watch,
   * and so does one told to stop, whose turn the next child has to resume.
   */
  private checkResume(event: ClaudeEvent, nativeId: string): boolean {
    const reason = resumeFailure(event, nativeId);
    if (reason) {
      this.abandonResume(nativeId, reason);
      return false;
    }
    if (namedConversation(event)) this.resumeWasNamed = true;
    if ((event.type === "result" || event.type === "error") && this.resumeWasNamed && !this.process?.killed) {
      const key = sessionKey(this.options);
      const { cwd, sessionId } = this.options;
      this.resumingInterrupted = null;
      this.updateCatalog("clear the interrupted conversation", (catalog) => {
        unrecordedInterruptions.delete(key);
        const settled = withInterrupted(catalog, sessionId, null);
        return settled.activeSessionId === nativeId ? settled : catalogRecordSession(settled, nativeId, cwd);
      });
    }
    return true;
  }

  /** End a child that lacks the interrupted conversation, before it reads another prompt. */
  private abandonResume(nativeId: string, reason: string): void {
    this.resumingInterrupted = null;
    // Without a record there was a reset, which wins.
    this.saveInterruption("record the lost conversation", { nativeId, resumable: false }, true);
    const turn = this.activeTurn;
    this.activeTurn = null;
    this.process = null;
    void this.stopProcess?.().catch(() => undefined);
    this.stopProcess = undefined;
    turn?.reject(interruptedConversationError(this.options.agentName, reason, true));
  }

  private adoptSession(nativeId: string): void {
    this.claudeSessionId = nativeId;
    const { cwd, sessionId } = this.options;
    // A stopped child can still name its conversation before it exits.
    const namesStopped = Boolean(this.process?.killed);
    this.updateCatalog(`record Claude session ${nativeId}`, (catalog) => {
      const interrupted = catalog.interrupted?.[sessionId];
      const recorded = catalogRecordSession(catalog, nativeId, cwd);
      return namesStopped && interrupted
        ? withInterrupted(recorded, sessionId, { ...interrupted, nativeId })
        : recorded;
    });
  }

  private updateCatalog(change: string, mutate: (catalog: SessionCatalog) => SessionCatalog, onFailure?: () => void): void {
    const { agentName } = this.options;
    void updateSessionCatalog(this.catalogDirectory, mutate, async (error) => {
      onFailure?.();
      const message = `[openscout] failed to ${change} in catalog for ${agentName}: ${errorMessage(error)}`;
      console.error(`[openscout-runtime] ${message}`);
      await appendBoundedLog(this.stderrLogPath, `${message}\n`).catch(() => undefined);
    });
  }

  async answerQuestion(blockId: string, answer: string[]): Promise<void> {
    if (!this.process?.stdin) {
      throw new Error(`Claude stream-json session for ${this.options.agentName} is not running.`);
    }

    this.process.stdin.write(
      JSON.stringify({
        type: "tool_result",
        tool_use_id: blockId,
        content: answer.join(", "),
      }) + "\n",
    );
  }

  private stopProcess: (() => Promise<void>) | undefined;

  async shutdown(options: { resetSession?: boolean } = {}): Promise<void> {
    if (!options.resetSession) this.recordInterruption();
    const turn = this.activeTurn;
    this.activeTurn = null;
    if (turn) {
      turn.reject(new Error(`Claude stream-json session for ${this.options.agentName} was shut down.`));
    }

    const stop = this.stopProcess;
    this.stopProcess = undefined;
    this.process = null;
    this.starting = null;
    this.startGeneration += 1;
    this.resumedSessionId = null;

    try {
      await stop?.();
    } finally {
      // Stopping a child that just exited can fail. The reset still has to land.
      if (options.resetSession) {
        this.claudeSessionId = null;
        await resetCatalogSession(this.catalogDirectory, this.options);
      } else {
        await drainSessionCatalogWrites(this.catalogDirectory);
      }
    }
  }

  private async ensureReadyForTurn(): Promise<void> {
    await this.ensureStarted();
  }

  private configSignature(options: SessionRequestOptions): string {
    return JSON.stringify({
      cwd: options.cwd,
      sessionId: options.sessionId,
      systemPrompt: options.systemPrompt,
      launchArgs: Array.isArray(options.launchArgs) ? options.launchArgs : [],
      nativeSession: options.nativeSession ?? null,
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.isAlive()) {
      return;
    }
    if (this.starting) {
      return this.starting;
    }

    const starting = this.startSession();
    this.starting = starting;
    try {
      await starting;
    } finally {
      // A shutdown may have let a newer start take this place.
      if (this.starting === starting) this.starting = null;
    }
  }

  private async startSession(): Promise<void> {
    const generation = this.startGeneration;
    await mkdir(this.options.runtimeDirectory, { recursive: true });
    await mkdir(this.options.logsDirectory, { recursive: true });
    await writeFile(join(this.options.runtimeDirectory, "prompt.txt"), this.options.systemPrompt);
    const catalog = await readSessionCatalog(this.catalogDirectory);
    const interrupted = unrecordedInterruptions.get(sessionKey(this.options)) ?? catalog.interrupted?.[this.options.sessionId];
    if (interrupted && !(interrupted.resumable && interrupted.nativeId)) {
      throw interruptedConversationError(this.options.agentName, interrupted.nativeId
        ? `conversation ${interrupted.nativeId} cannot be resumed`
        : "Claude had not named the conversation yet, so it cannot be resumed");
    }
    this.claudeSessionId = interrupted ? interrupted.nativeId : catalog.activeSessionId;
    this.resumedSessionId = interrupted ? null : this.claudeSessionId;
    this.resumingInterrupted = interrupted?.nativeId ?? null;
    this.resumeWasNamed = false;

    const args = [
      "--verbose",
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--include-partial-messages",
      "--append-system-prompt", this.options.systemPrompt,
      ...(this.options.nativeSession || interrupted ? stripResumeArgs(this.options.launchArgs ?? []) : this.options.launchArgs ?? []),
      ...claudeStreamJsonResumeArgs(this.claudeSessionId, this.options.nativeSession, claudeNativeSessionExists),
    ];

    this.savesConversation = !args.includes("--no-session-persistence");
    const resuming = args.some(arg => /^(--resume|--continue|-r|-c)(=|$)/.test(arg));
    this.initialContext = resuming ? "" : await this.options.captureInitialContext?.() ?? "";

    const claudeExecutable = resolveClaudeExecutable(process.env)?.path ?? "claude";
    const env = await withClaudeCredential(buildManagedAgentEnvironment({
      agentName: this.options.agentName,
      currentDirectory: this.options.cwd,
      harness: "claude",
      ...(this.options.crewRole ? { crewRole: this.options.crewRole } : {}),
      baseEnv: process.env,
    }));
    // A shutdown while the credential was read must not leave a process behind.
    if (this.startGeneration !== generation) {
      throw new Error(`Claude stream-json session for ${this.options.agentName} was shut down.`);
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(claudeExecutable, args, {
        cwd: this.options.cwd,
        stdio: "pipe",
        detached: isolateStdioProcessGroup,
        env,
      });
    } catch (error) {
      throw new Error(`Failed to spawn claude: ${errorMessage(error)}`);
    }

    this.stopProcess = ownedStdioProcessCleanup(child);
    this.liveRevision++;
    this.process = child;

    // Catch spawn errors (e.g. ENOENT when "claude" is not in PATH).
    // Without this handler, the error event becomes an uncaught exception
    // that crashes the entire broker process.
    child.on("error", (error) => {
      if (this.process !== child) {
        return;
      }
      console.error(`[openscout-runtime] claude process error for ${this.options.agentName}: ${error.message}`);
      this.process = null;
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = null;
        turn.reject(new Error(`Claude process error: ${error.message}`));
      }
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    // An interrupted child can be replaced before it finishes its last line.
    // Those bytes are not the start of this child's output, here or in the log.
    let unfinishedLine = "";
    void appendBoundedLog(this.stdoutLogPath, "\n").catch(() => undefined);
    child.stdout.on("data", (chunk: string) => {
      if (this.process !== child) {
        return;
      }
      void appendBoundedLog(this.stdoutLogPath, redactSecrets(chunk)).catch(() => undefined);
      const lines = (unfinishedLine + chunk).split("\n");
      unfinishedLine = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        // An earlier line can end this child.
        if (this.process !== child) return;
        this.handleEvent(JSON.parse(trimmed) as ClaudeEvent);
      }
    });
    let stderrTail = "";
    child.stderr.on("data", (chunk: string) => {
      void appendBoundedLog(this.stderrLogPath, redactSecrets(chunk)).catch(() => undefined);
      if (this.process !== child || !this.resumingInterrupted) return;
      // Claude can report a missing conversation here alone, and exit.
      stderrTail = (stderrTail + chunk).slice(-4_096);
      const reason = resumeFailure({ type: "error", message: stderrTail }, this.resumingInterrupted);
      if (reason) this.abandonResume(this.resumingInterrupted, reason);
    });

    child.on("close", (code: number | null) => {
      if (this.process !== child) {
        return;
      }
      this.process = null;
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = null;
        if (code === 0) {
          const output = resolveClaudeStreamJsonOutput(undefined, turn.output);
          if (output) {
            turn.resolve(output);
          } else {
            turn.reject(emptyClaudeOutputError());
          }
        } else {
          turn.reject(new Error(`Claude exited with code ${code}${this.resumingInterrupted && !child.killed
            ? ` while it resumed conversation ${this.resumingInterrupted} after a stopped turn. This prompt may have run in part. Ask again to resume that conversation, or start a new session.`
            : ""}`));
        }
      }
    });
  }

  private handleEvent(event: ClaudeEvent): void {
    if (this.resumingInterrupted && !this.checkResume(event, this.resumingInterrupted)) return;

    if (event.type === "system" && event.subtype === "init") {
      this.apiKeySource = event.apiKeySource;
      const nextSessionId = event.session_id ?? event.sessionId ?? null;
      if (nextSessionId) {
        if (this.activeTurn?.onNativeSession) {
          void Promise.resolve(this.activeTurn.onNativeSession(nextSessionId)).catch(() => undefined);
        }
        if (nextSessionId !== this.claudeSessionId) this.adoptSession(nextSessionId);
      }
      return;
    }

    const turn = this.activeTurn;
    if (!turn) {
      return;
    }

    if (event.type === "assistant") {
      const content = event.message?.content ?? event.content ?? [];
      for (const part of content) {
        if (part.type === "text" && part.text) {
          turn.output.push(part.text);
        }
      }
      return;
    }

    if (event.type === "result") {
      this.attentionUnsafe = false;
      if (event.usage || event.total_cost_usd !== undefined) {
        turn.telemetry.usage = { ...event.usage, estimatedUsd: event.total_cost_usd, apiKeySource: this.apiKeySource };
      }
      const resultError = claudeResultErrorMessage(event);
      this.activeTurn = null;
      if (resultError) {
        turn.reject(new Error(resultError));
        return;
      }

      const output = resolveClaudeStreamJsonOutput(event.result, turn.output);
      if (!output) {
        turn.reject(emptyClaudeOutputError());
        return;
      }

      turn.resolve(output);
      return;
    }

    if (event.type === "error") {
      this.attentionUnsafe = true;
      this.activeTurn = null;
      turn.reject(new Error(event.error?.message ?? event.message ?? "Unknown Claude error"));
    }
  }
}

const sessions = new Map<string, ClaudeStreamJsonSession>();

function getOrCreateSession(options: SessionRequestOptions): ClaudeStreamJsonSession {
  const key = sessionKey(options);
  const existing = sessions.get(key);
  if (existing) {
    if (existing.matches(options)) {
      return existing;
    }
    void existing.shutdown({ resetSession: false }).catch((error) => {
      console.error(`[openscout-runtime] failed to shut down replaced Claude session for ${options.agentName}: ${errorMessage(error)}`);
    });
    sessions.delete(key);
  }

  const session = new ClaudeStreamJsonSession(options);
  sessions.set(key, session);
  return session;
}

export function existingClaudeNativeSession(agentName: string, sessionId: string) {
  const session = sessions.get(`${agentName}:${sessionId}`);
  if (!session) return undefined;
  return { observe: () => session.observeExisting(),
    submit: (expected: { sessionId: string; token: string }, action: "revive" | "steer", prompt: string) => session.submitExisting(expected, action, prompt) };
}

export async function ensureClaudeStreamJsonAgentOnline(options: SessionRequestOptions): Promise<{ sessionId: string | null }> {
  const session = getOrCreateSession(options);
  session.update(options);
  return session.ensureOnline();
}

export async function invokeClaudeStreamJsonAgent(options: InvocationOptions): Promise<ClaudeResult> {
  const session = getOrCreateSession(options);
  session.update(options);
  return session.invoke(options.prompt, options.timeoutMs, options.onNativeSession);
}

export async function interruptClaudeStreamJsonAgent(options: InterruptOptions): Promise<void> {
  const session = sessions.get(sessionKey(options));
  if (!session) {
    return;
  }
  session.update(options);
  await session.interrupt();
}

export function isClaudeStreamJsonAgentAlive(options: SessionRequestOptions): boolean {
  const session = sessions.get(sessionKey(options));
  return Boolean(session?.isAlive());
}

export async function answerClaudeStreamJsonQuestion(
  options: SessionRequestOptions,
  input: { blockId: string; answer: string[] },
): Promise<void> {
  const session = sessions.get(sessionKey(options));
  if (!session) {
    throw new Error(`Claude stream-json session for ${options.agentName} is not running.`);
  }

  session.update(options);
  await session.answerQuestion(input.blockId, input.answer);
}

export async function getClaudeStreamJsonAgentSnapshot(
  options: SessionRequestOptions,
): Promise<SessionState | null> {
  const stdoutLogPath = join(options.logsDirectory, "stdout.log");
  const [rawLog, catalog] = await Promise.all([
    readOptionalFile(stdoutLogPath),
    readSessionCatalog(options.runtimeDirectory),
  ]);

  if (!rawLog) {
    return null;
  }

  return buildClaudeStreamJsonSessionSnapshot(rawLog, options, catalog.activeSessionId);
}

export async function shutdownClaudeStreamJsonAgent(
  options: SessionRequestOptions,
  shutdownOptions: { resetSession?: boolean } = {},
): Promise<void> {
  const key = sessionKey(options);
  const session = sessions.get(key);
  if (!session) {
    if (shutdownOptions.resetSession) {
      await resetCatalogSession(options.runtimeDirectory, options);
    } else {
      await drainSessionCatalogWrites(options.runtimeDirectory);
    }
    return;
  }

  sessions.delete(key);
  await session.shutdown(shutdownOptions);
}

/** Deck connect starts the transport without submitting a prompt. */
export async function connectClaudeDeck(options: SessionRequestOptions): Promise<void> {
  const session = getOrCreateSession(options);
  session.update(options);
  await session.connectDeck();
}

/** Native conflict guard and accepted-start boundary; never queues a Deck turn. */
export async function startClaudeDeckTurn(options: InvocationOptions, signal?: AbortSignal): Promise<{ output: Promise<string>; sessionId: string | null }> {
  const session = getOrCreateSession(options);
  session.update(options);
  return session.startDeck(options.prompt, signal);
}

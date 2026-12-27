import { backgroundTranscript } from "./claude-attach.js";
// The answer a session gives to words typed into it, read from the harness's
// own transcript. A session the operator runs does not report back to Scout;
// its transcript is the only record of what it said. Only the lines written
// after the words were typed are read, and the turn is found by a marker the
// typed words carry, so an unrelated turn is never mistaken for the answer.

import { stat } from "node:fs/promises";

import { claudeTranscriptPathForSession, findLiveClaudeSession } from "../claude-session-records.js";

import { codexThreadHeldByChatGPTApp, codexThreadHolderPids, findClaudeSessionOutsideScout, findCodexTranscript } from "./deliver.js";
import { isAntigravityHarness, type ManagedLocalSessionHarness } from "../harness-adapter/runtime-descriptors.js";
import { openLineTail } from "./line-tail.js";

export type SessionReply =
  /** No finished answer yet. `accepted` says the transcript recorded the typed words. */
  | { state: "pending"; accepted: boolean }
  | { state: "answered"; text: string }
  /** The turn that took the words was interrupted before it answered. */
  | { state: "aborted" };

type Row = Record<string, unknown>;

function parseRow(line: string): Row | null {
  if (!line.trim()) return null;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
  } catch {
    return null; // A line still being written; the next read sees it whole.
  }
}

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}

function blocks(content: unknown): Row[] {
  return Array.isArray(content) ? content.map(record).filter((block): block is Row => block !== null) : [];
}

function blockText(content: unknown, types: readonly string[]): string {
  if (typeof content === "string") return content;
  return blocks(content)
    .filter((block) => types.includes(String(block.type)) && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("\n");
}

/**
 * A transcript read one line at a time. Once the turn that took the words has
 * ended, later lines change nothing.
 */
type ReplyScan = {
  push(line: string): void;
  reply(options?: { idle?: boolean }): SessionReply;
};

function scanAll(scan: ReplyScan, text: string, options?: { idle?: boolean }): SessionReply {
  for (const line of text.split("\n")) scan.push(line);
  return scan.reply(options);
}

/**
 * Codex writes `task_complete` with the turn's last message when a turn ends
 * and `turn_aborted` when it is interrupted. The answer is the first of those
 * after the user message that carries the marker.
 */
function codexReplyScan(marker: string): ReplyScan {
  let accepted = false;
  let lastMessage = "";
  let ended: SessionReply | null = null;
  return {
    push(line) {
      if (ended) return;
      const row = parseRow(line);
      const payload = record(row?.payload);
      if (!row || !payload) return;
      const type = String(payload.type);
      if (row.type === "event_msg" && type === "user_message") {
        if (!accepted && typeof payload.message === "string" && payload.message.includes(marker)) accepted = true;
        return;
      }
      if (row.type === "response_item" && type === "message") {
        if (payload.role === "user") {
          if (!accepted && blockText(payload.content, ["input_text", "text"]).includes(marker)) accepted = true;
        } else if (accepted && payload.role === "assistant") {
          const said = blockText(payload.content, ["output_text", "text"]);
          if (said.trim()) lastMessage = said;
        }
        return;
      }
      if (!accepted || row.type !== "event_msg") return;
      if (type === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
        lastMessage = payload.message;
      } else if (type === "task_complete") {
        const final = typeof payload.last_agent_message === "string" && payload.last_agent_message.trim()
          ? payload.last_agent_message
          : lastMessage;
        ended = { state: "answered", text: final.trim() };
      } else if (type === "turn_aborted") {
        ended = { state: "aborted" };
      }
    },
    reply: () => ended ?? { state: "pending", accepted },
  };
}

export function codexReplyFromTranscript(text: string, marker: string): SessionReply {
  return scanAll(codexReplyScan(marker), text);
}

/**
 * Claude Code has no single end-of-turn record across versions, so three
 * signals are accepted, each only after assistant text that follows the last
 * tool result: `stop_reason: "end_turn"`, the `turn_duration` system record,
 * and the harness's own report that the session is idle (`idle`).
 */
function claudeReplyScan(marker: string): ReplyScan {
  let accepted = false;
  let answer = "";
  let toolPending = false;
  let ended: SessionReply | null = null;
  const answered = (): SessionReply => ({ state: "answered", text: answer.trim() });
  return {
    push(line) {
      if (ended) return;
      const row = parseRow(line);
      if (!row || row.isSidechain === true) return;
      const message = record(row.message);
      if (row.type === "user") {
        const content = message?.content;
        if (blocks(content).some((block) => block.type === "tool_result")) {
          if (accepted) {
            answer = "";
            toolPending = false;
          }
          return;
        }
        const said = blockText(content, ["text"]);
        if (!accepted) {
          if (said.includes(marker)) accepted = true;
          return;
        }
        if (row.isMeta === true || !said.trim()) return;
        if (said.trimStart().startsWith("[Request interrupted")) {
          ended = { state: "aborted" };
          return;
        }
        // The next prompt: the turn that took our words has ended.
        if (answer.trim() && !toolPending) ended = answered();
        return;
      }
      if (!accepted) return;
      if (row.type === "assistant") {
        const said = blockText(message?.content, ["text"]);
        if (said.trim()) answer = answer ? `${answer}\n\n${said}` : said;
        if (blocks(message?.content).some((block) => block.type === "tool_use")) toolPending = true;
        if (message?.stop_reason === "end_turn" && answer.trim()) ended = answered();
        return;
      }
      if (row.type === "system" && row.subtype === "turn_duration" && answer.trim() && !toolPending) ended = answered();
    },
    reply(options = {}) {
      if (ended) return ended;
      if (options.idle && accepted && answer.trim() && !toolPending) return answered();
      return { state: "pending", accepted };
    },
  };
}

export function claudeReplyFromTranscript(text: string, marker: string, options: { idle?: boolean } = {}): SessionReply {
  return scanAll(claudeReplyScan(marker), text, options);
}

/**
 * Antigravity records `USER_INPUT`, `PLANNER_RESPONSE` (with optional
 * `tool_calls`), `GENERIC` (tool results), and `ERROR_MESSAGE` rows in
 * `brain/<id>/.system_generated/logs/transcript.jsonl`.
 *
 * A `PLANNER_RESPONSE` after our `USER_INPUT` marker with zero `tool_calls`
 * ends the turn cleanly; when the final step also emitted a status tool call
 * (`update_steps`), `options.idle` settles the answer once pending tool calls
 * clear.
 */
function antigravityReplyScan(marker: string): ReplyScan {
  let accepted = false;
  let lastPlannerText = "";
  let pendingTools = 0;
  let ended: SessionReply | null = null;
  const answered = (): SessionReply => ({ state: "answered", text: lastPlannerText.trim() });
  return {
    push(line) {
      if (ended) return;
      const step = parseRow(line);
      if (!step) return;
      const content = typeof step.content === "string" ? step.content : "";
      if (step.type === "USER_INPUT") {
        if (!accepted) {
          if (content.includes(marker)) accepted = true;
          return;
        }
        if (step.source === "USER_EXPLICIT" && lastPlannerText.trim() && pendingTools === 0) {
          ended = answered();
        }
        return;
      }
      if (!accepted) return;
      if (step.type === "PLANNER_RESPONSE") {
        const trimmed = content.trim();
        const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls.length : 0;
        if (trimmed) lastPlannerText = trimmed;
        pendingTools = toolCalls;
        if (toolCalls === 0 && trimmed) {
          ended = answered();
        }
        return;
      }
      if (step.type === "GENERIC" && step.source === "MODEL") {
        pendingTools = Math.max(0, pendingTools - 1);
        return;
      }
      if (step.type === "ERROR_MESSAGE") {
        const status = typeof step.status === "string" ? step.status.toUpperCase() : "";
        if (status.includes("CANCEL")) {
          ended = { state: "aborted" };
        }
      }
    },
    reply(options = {}) {
      if (ended) return ended;
      if (options.idle && accepted && lastPlannerText.trim() && pendingTools === 0) {
        return answered();
      }
      return { state: "pending", accepted };
    },
  };
}

export function antigravityReplyFromTranscript(
  text: string,
  marker: string,
  options: { idle?: boolean } = {},
): SessionReply {
  return scanAll(antigravityReplyScan(marker), text, options);
}

export type SessionReplyReader = {
  path: string;
  /** Where reading starts: the transcript's end when the reader was first opened. */
  offset: number;
  /** The transcript's size at the last read, to tell a quiet transcript from a growing one. */
  size(): number;
  read(options?: { idle?: boolean }): Promise<SessionReply>;
};

/**
 * Open the session's transcript at its current end. Call it before typing, so
 * the reader sees exactly what the typed words caused. Returns null when the
 * transcript cannot be found; the caller then needs another way to hear back.
 *
 * `fromOffset` reopens a reader where an earlier one started, after the words
 * were typed: a runtime that restarted reads the same turn the first one saw.
 */
export async function openSessionReplyReader(input: {
  sessionId: string;
  harness: ManagedLocalSessionHarness;
  marker: string;
  /** Folders the session may be running in; Claude files its transcript by folder. */
  cwds?: Array<string | null | undefined>;
  fromOffset?: number;
}): Promise<SessionReplyReader | null> {
  let path: string | null = null;
  if (input.harness === "codex") {
    path = await findCodexTranscript(input.sessionId);
  } else if (isAntigravityHarness(input.harness)) {
    const { findAntigravityTranscript } = await import("../harness-adapter/antigravity-app-socket.js");
    path = findAntigravityTranscript(input.sessionId);
  } else {
    const live = await findLiveClaudeSession(input.sessionId).catch(() => null);
    if (live?.kind === "bg") path = await backgroundTranscript(live).catch(() => null);
    for (const cwd of [live?.cwd, ...(input.cwds ?? [])]) {
      if (path) break;
      path = cwd ? claudeTranscriptPathForSession(cwd, input.sessionId) : null;
    }
  }
  if (!path) return null;
  const end = (await stat(path).catch(() => null))?.size;
  if (end === undefined) return null;
  const offset = input.fromOffset === undefined ? end : Math.min(Math.max(0, input.fromOffset), end);
  // Each line is read once, however long the turn runs: a poll costs what
  // was appended since the last one.
  const tail = openLineTail(path, offset);
  const scan =
    input.harness === "codex"
      ? codexReplyScan(input.marker)
      : isAntigravityHarness(input.harness)
        ? antigravityReplyScan(input.marker)
        : claudeReplyScan(input.marker);
  return {
    path,
    offset,
    size: () => tail.size(),
    async read(options = {}) {
      if (!await tail.read((line) => scan.push(line))) return { state: "pending", accepted: false };
      return scan.reply(options);
    },
  };
}

/**
 * Whether a harness process still has the session open, and whether that
 * harness says it is idle. Claude Code and Antigravity report idleness from
 * their on-disk status records; Codex turn ends are read from its transcript.
 *
 * `outsideScout` reads the process a person runs, not a copy Scout runs on
 * the same session: an idle copy says nothing about a turn in their pane.
 */
export async function readSessionHolderState(
  sessionId: string,
  harness: ManagedLocalSessionHarness,
  options: { outsideScout?: boolean } = {},
): Promise<{ live: boolean; idle: boolean }> {
  if (harness === "claude") {
    const live = options.outsideScout
      ? await findClaudeSessionOutsideScout(sessionId)
      : await findLiveClaudeSession(sessionId);
    // "shell" is a finished turn with a background shell still running.
    return { live: live !== null, idle: live?.status === "idle" || live?.status === "shell" };
  }
  if (isAntigravityHarness(harness)) {
    const { antigravitySessionLockOwner, readAntigravityDiskActivity } = await import("../harness-adapter/antigravity-app-socket.js");
    const [lock, activity] = await Promise.all([
      antigravitySessionLockOwner(sessionId),
      readAntigravityDiskActivity(sessionId),
    ]);
    const live = options.outsideScout ? lock.heldByDesktopApp : lock.held;
    return { live, idle: activity === "idle" };
  }
  const held = (await codexThreadHolderPids(sessionId)).length > 0 || await codexThreadHeldByChatGPTApp(sessionId);
  return { live: held, idle: false };
}

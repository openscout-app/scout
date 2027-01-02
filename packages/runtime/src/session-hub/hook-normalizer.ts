import { randomUUID } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";

import { classifyClaudeCodePrompt } from "@openscout/agent-sessions/adapters/claude-code/prompt-markup";
import { promptRequestText } from "@openscout/agent-sessions/client";
import { projectCodexAssistantText } from "@openscout/agent-sessions/adapters/codex/host-metadata";
import { redactSecrets as redactRegisteredSecrets } from "@openscout/agent-sessions/secret-redaction";
import type {
  HubEventInput,
  HubHookEnvelope,
  HubHookHarness,
  HubNormalizedHookResult,
} from "@openscout/protocol";

import { redactSecrets as redactTraceSecrets } from "../trace-rotation/redact.js";

export interface NormalizeHookOptions {
  now?: () => number;
  createEventId?: () => string;
}

// A harness may keep only the byline, or flatten the blank line before it.
// Allow parentheses in the executable path. Stop at the first reply command
// so a quoted byline cannot consume the actual byline after flattening.
const manualReply = /Text in this terminal stays here\. (?:Wait for joined work\. )?Use the Scout reply tool with ref \S+ or run (?:(?! reply --as )[^\n])+ reply --as \S+ --ref \S+ "<answer>"\./.source;
const peerNote = /(?:Scout connects agents\.|Your final answer is the reply\.|You may edit the workspace|Only edit files|FYI\.|Explicit completion required\.)[^()\n]*/.source;
const sender = /(?:unverified sender )?\S+ through Scout\./.source;
function scoutFooter(byline: string): RegExp {
  return new RegExp(String.raw`(?:^|\r?\n\r?\n| )\((?:${byline})\)(?:\s+Scout task \S+)?\s*$`);
}
export const SCOUT_DELIVERY_FOOTER = scoutFooter(
  `From ${sender}(?: (?:${peerNote}|${manualReply}))?|For your information, from ${sender} No reply needed\\.`,
);
export const SCOUT_OPERATOR_FOOTER = scoutFooter(
  `Via Scout\\. (?:Your final answer is the reply\\.|FYI\\. No reply needed\\.|${manualReply})`,
);

export function withoutScoutFooter(text: string, footer: RegExpExecArray | null): string {
  if (!footer) return text;
  const body = text.slice(0, footer.index);
  const mayHavePrefix = footer[0].trimStart().startsWith("(From ")
    || footer[0].includes("Text in this terminal stays here.") || footer[0].includes("FYI. No reply needed.");
  return mayHavePrefix
    ? body.replace(/^Scout message(?:\r?\n\r?\n| )(?=\s*[!/#@&])/u, "")
    : body;
}

const MAX_INLINE_TEXT_CHARS = 8_192;
const MAX_SUMMARY_CHARS = 2_048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

const EXTRA_SECRET_PATTERNS: readonly { regex: RegExp; replace: string }[] = [
  // Scout Hub runner, bridge, and turn credentials
  { regex: /\b(?:oshub|osbr)_[A-Za-z0-9._-]{12,}\b/g, replace: "[redacted]" },
  { regex: /\bst1\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g, replace: "[redacted]" },
  // Vercel access/personal tokens
  { regex: /\b(?:vcp|vca)_[A-Za-z0-9_-]{16,}\b/g, replace: "[redacted]" },
  // Standalone Bearer tokens (with or without Authorization header prefix)
  { regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replace: "$1[redacted]" },
  // URL userinfo credentials (https://user:pass@host)
  { regex: /(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, replace: "$1[redacted]$2" },
  // Key=value / JSON key:"value" secret assignments in free-form tool output
  {
    regex: /((?:["']?)(?:[A-Z0-9_]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY))(?:["']?)\s*[:=]\s*["']?)([^\s"',;}\]]{8,})/gi,
    replace: "$1[redacted]",
  },
];

export function redactHookText(text: string): string {
  let scrubbed = redactRegisteredSecrets(text);
  scrubbed = redactTraceSecrets(scrubbed).text;
  for (const { regex, replace } of EXTRA_SECRET_PATTERNS) {
    regex.lastIndex = 0;
    scrubbed = scrubbed.replace(regex, replace);
  }
  return scrubbed;
}

function truncateText(text: string, maxChars: number): string {
  const safe = redactHookText(text);
  return safe.length > maxChars ? `${safe.slice(0, maxChars - 1)}…` : safe;
}

function sanitizeToolInput(input: unknown): unknown {
  if (input === null || input === undefined) return undefined;
  if (typeof input === "string") return truncateText(input, MAX_SUMMARY_CHARS);
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => sanitizeToolInput(item));
  }
  if (isRecord(input)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, val] of Object.entries(input)) {
      if (count >= 25) break;
      count += 1;
      if (/token|secret|password|api_?key|authorization/i.test(key)) {
        out[key] = "[redacted]";
      } else if (typeof val === "string") {
        out[key] = truncateText(val, MAX_SUMMARY_CHARS);
      } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
        out[key] = val;
      } else if (Array.isArray(val)) {
        out[key] = val.slice(0, 12).map((item) =>
          typeof item === "string"
            ? truncateText(item, 512)
            : isRecord(item) || Array.isArray(item)
              ? sanitizeToolInput(item)
              : item,
        );
      } else if (isRecord(val)) {
        out[key] = "[object]";
      }
    }
    return out;
  }
  return undefined;
}

function summarizeOutput(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? truncateText(trimmed, MAX_SUMMARY_CHARS) : undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) parts.push(item.trim());
      else if (isRecord(item) && typeof item.text === "string" && item.text.trim()) {
        parts.push(item.text.trim());
      }
    }
    const joined = parts.join("\n").trim();
    return joined ? truncateText(joined, MAX_SUMMARY_CHARS) : undefined;
  }
  if (isRecord(value)) {
    const direct = firstString(value.stdout, value.output, value.text, value.message, value.error);
    if (direct) return truncateText(direct, MAX_SUMMARY_CHARS);
    try {
      return truncateText(JSON.stringify(sanitizeToolInput(value)), MAX_SUMMARY_CHARS);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeCandidatePath(rawPath: string, projectRoot?: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return null;
  if (isAbsolute(trimmed)) return trimmed;
  if (projectRoot) return resolve(projectRoot, trimmed);
  return trimmed;
}

function extractPatchPaths(patchText: string): string[] {
  const found: string[] = [];
  const patchHeaderRe = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/gm;
  for (const match of patchText.matchAll(patchHeaderRe)) {
    if (match[1]) found.push(match[1].trim());
  }
  const unifiedRe = /^\+\+\+\s+b\/(.+)$/gm;
  for (const match of patchText.matchAll(unifiedRe)) {
    if (match[1] && match[1].trim() !== "/dev/null") found.push(match[1].trim());
  }
  return found;
}

export function extractCandidatePathsFromToolData(
  value: unknown,
  projectRoot?: string,
): string[] {
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const normalized = normalizeCandidatePath(raw, projectRoot);
    if (normalized) seen.add(normalized);
  };

  const visit = (node: unknown, depth: number) => {
    if (depth > 4 || node === null || node === undefined) return;
    if (typeof node === "string") {
      if (node.includes("*** Update File:") || node.includes("*** Add File:") || node.includes("+++ b/")) {
        for (const extracted of extractPatchPaths(node)) add(extracted);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 50)) visit(item, depth + 1);
      return;
    }
    if (!isRecord(node)) return;

    for (const key of [
      "file_path",
      "filePath",
      "path",
      "Path",
      "target_file",
      "targetFile",
      "target_path",
      "targetPath",
      "notebook_path",
      "notebookPath",
      "output_path",
      "outputPath",
      "destination",
    ]) {
      add(node[key]);
    }
    for (const listKey of ["paths", "files", "createdFiles", "modifiedFiles", "touchedFiles", "artifacts"]) {
      const list = node[listKey];
      if (Array.isArray(list)) {
        for (const item of list.slice(0, 50)) {
          if (typeof item === "string") add(item);
          else if (isRecord(item)) visit(item, depth + 1);
        }
      }
    }
    for (const textKey of ["patch", "input", "diff", "content"]) {
      if (typeof node[textKey] === "string") {
        for (const extracted of extractPatchPaths(node[textKey] as string)) add(extracted);
      }
    }
    if (Array.isArray(node.edits)) {
      for (const edit of node.edits.slice(0, 30)) visit(edit, depth + 1);
    }
  };

  visit(value, 0);
  return [...seen];
}

function projectNameFromRoot(projectRoot?: string): string | undefined {
  if (!projectRoot) return undefined;
  const name = basename(projectRoot.replace(/\/+$/, ""));
  return name || undefined;
}

function parseTimestamp(payload: Record<string, unknown>, fallback: number): number {
  const candidates = [payload.at, payload.timestamp, payload.ts];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return fallback;
}

function makeEventFactory(options: NormalizeHookOptions) {
  const createEventId = options.createEventId ?? (() => randomUUID());
  return (
    kind: HubEventInput["kind"],
    payload: Record<string, unknown>,
    at: number,
    turnId?: string | null,
  ): HubEventInput => ({
    eventId: createEventId(),
    kind,
    ...(turnId !== undefined ? { turnId } : {}),
    payload,
    at,
  });
}

export function normalizeClaudeHookPayload(
  payload: Record<string, unknown>,
  envelopeSessionId?: string,
  receivedAt?: number,
  options: NormalizeHookOptions = {},
): HubNormalizedHookResult {
  const now = receivedAt ?? (options.now ?? Date.now)();
  const at = parseTimestamp(payload, now);
  const event = makeEventFactory(options);

  const sessionId = firstString(
    payload.session_id,
    payload.sessionId,
    envelopeSessionId,
  ) ?? null;
  const projectRoot = firstString(payload.cwd, payload.project_root, payload.projectRoot);
  const projectName = firstString(payload.project_name, payload.projectName) ?? projectNameFromRoot(projectRoot);
  const transcriptPath = firstString(payload.transcript_path, payload.transcriptPath);
  const turnId = firstString(payload.turn_id, payload.turnId) ?? null;
  const eventName = firstString(payload.hook_event_name, payload.event, payload.type) ?? "";

  const events: HubEventInput[] = [];
  const candidatePaths = new Set<string>();
  const addCandidates = (paths: string[]) => {
    for (const p of paths) candidatePaths.add(p);
  };

  switch (eventName) {
    case "SessionStart": {
      events.push(
        event(
          "session.upsert",
          {
            harness: "claude",
            ...(projectRoot ? { projectRoot } : {}),
            ...(projectName ? { projectName } : {}),
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(firstString(payload.source) ? { source: firstString(payload.source) } : {}),
            ...(firstString(payload.model) ? { model: firstString(payload.model) } : {}),
            ...(firstString(payload.permission_mode) ? { permissionMode: firstString(payload.permission_mode) } : {}),
          },
          at,
          turnId,
        ),
        event("session.status", { status: "running", reason: "session_start" }, at, turnId),
      );
      break;
    }

    case "UserPromptSubmit": {
      const submitted = firstString(payload.prompt, payload.user_prompt, payload.text, payload.message);
      const prompt = submitted && promptRequestText(classifyClaudeCodePrompt(submitted));
      events.push(
        event(
          "turn.user",
          {
            text: prompt ? truncateText(prompt, MAX_INLINE_TEXT_CHARS) : "",
            ...(projectRoot ? { cwd: projectRoot } : {}),
          },
          at,
          turnId,
        ),
        event("session.status", { status: "running", reason: "user_prompt" }, at, turnId),
      );
      break;
    }

    case "PreToolUse": {
      const toolName = firstString(payload.tool_name, payload.toolName) ?? "unknown";
      const toolUseId = firstString(payload.tool_use_id, payload.toolUseId);
      const touched = extractCandidatePathsFromToolData(payload.tool_input, projectRoot);
      addCandidates(touched);
      events.push(
        event(
          "tool.start",
          {
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ...(payload.tool_input !== undefined ? { toolInput: sanitizeToolInput(payload.tool_input) } : {}),
            ...(touched.length > 0 ? { candidatePaths: touched } : {}),
          },
          at,
          turnId,
        ),
      );
      break;
    }

    case "PermissionRequest": {
      const toolName = firstString(payload.tool_name, payload.toolName) ?? "unknown";
      const toolUseId = firstString(payload.tool_use_id, payload.toolUseId);
      const requestId = firstString(payload.request_id, payload.requestId, toolUseId) ?? randomUUID();
      const message = firstString(payload.message, payload.reason);
      events.push(
        event(
          "permission.requested",
          {
            requestId,
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ...(payload.tool_input !== undefined ? { toolInput: sanitizeToolInput(payload.tool_input) } : {}),
            ...(message ? { message: truncateText(message, MAX_SUMMARY_CHARS) } : {}),
            ...(Array.isArray(payload.permission_suggestions)
              ? { suggestions: payload.permission_suggestions.slice(0, 10) }
              : {}),
          },
          at,
          turnId,
        ),
        event(
          "session.status",
          { status: "waiting_permission", requestId, waitingFor: toolName },
          at,
          turnId,
        ),
      );
      break;
    }

    case "PostToolUse": {
      const toolName = firstString(payload.tool_name, payload.toolName) ?? "unknown";
      const toolUseId = firstString(payload.tool_use_id, payload.toolUseId);
      const touched = [
        ...extractCandidatePathsFromToolData(payload.tool_input, projectRoot),
        ...extractCandidatePathsFromToolData(payload.tool_response ?? payload.tool_output, projectRoot),
      ];
      addCandidates(touched);
      const uniqueTouched = [...new Set(touched)];
      const outputSummary = summarizeOutput(payload.tool_response ?? payload.tool_output);
      const isError = Boolean(
        payload.is_error
          || (isRecord(payload.tool_response) && payload.tool_response.is_error === true),
      );
      events.push(
        event(
          "tool.end",
          {
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ok: !isError,
            ...(outputSummary ? { outputSummary } : {}),
            ...(uniqueTouched.length > 0 ? { touchedPaths: uniqueTouched } : {}),
          },
          at,
          turnId,
        ),
      );
      break;
    }

    case "SubagentStop": {
      const agentId = firstString(payload.agent_id, payload.subagent_id);
      const agentType = firstString(payload.agent_type, payload.subagent_type);
      const reason = firstString(payload.reason, payload.stop_reason) ?? "subagent_stop";
      events.push(
        event(
          "turn.done",
          {
            subagent: true,
            reason,
            ...(agentId ? { agentId } : {}),
            ...(agentType ? { agentType } : {}),
            ...(typeof payload.stop_hook_active === "boolean" ? { stopHookActive: payload.stop_hook_active } : {}),
          },
          at,
          turnId,
        ),
      );
      break;
    }

    case "Stop": {
      const reason = firstString(payload.reason, payload.stop_reason) ?? "stop";
      const lastMessage = firstString(payload.last_assistant_message, payload.lastAssistantMessage);
      if (lastMessage) {
        events.push(
          event(
            "turn.assistant",
            { text: truncateText(lastMessage, MAX_INLINE_TEXT_CHARS) },
            at,
            turnId,
          ),
        );
      }
      events.push(
        event(
          "turn.done",
          {
            reason,
            ...(typeof payload.stop_hook_active === "boolean" ? { stopHookActive: payload.stop_hook_active } : {}),
          },
          at,
          turnId,
        ),
        event("session.status", { status: "idle", reason }, at, turnId),
      );
      break;
    }

    case "SessionEnd": {
      const reason = firstString(payload.reason) ?? "session_end";
      events.push(
        event("session.status", { status: "completed", reason }, at, turnId),
      );
      break;
    }

    default:
      break;
  }

  return {
    sessionId,
    harness: "claude",
    ...(projectRoot ? { projectRoot } : {}),
    ...(projectName ? { projectName } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    events,
    candidatePaths: [...candidatePaths],
  };
}

export function normalizeCodexHookPayload(
  payload: Record<string, unknown>,
  envelopeSessionId?: string,
  receivedAt?: number,
  options: NormalizeHookOptions = {},
): HubNormalizedHookResult {
  const now = receivedAt ?? (options.now ?? Date.now)();
  const at = parseTimestamp(payload, now);
  const event = makeEventFactory(options);

  const sessionId = firstString(
    payload.session_id,
    payload.sessionId,
    payload["thread-id"],
    payload.thread_id,
    payload.threadId,
    payload.conversation_id,
    envelopeSessionId,
  ) ?? null;
  const projectRoot = firstString(payload.cwd, payload.workdir, payload.project_root, payload.projectRoot);
  const projectName = firstString(payload.project_name, payload.projectName) ?? projectNameFromRoot(projectRoot);
  const transcriptPath = firstString(
    payload.transcript_path,
    payload.transcriptPath,
    payload.rollout_path,
    payload.rolloutPath,
  );
  const turnId = firstString(payload["turn-id"], payload.turn_id, payload.turnId) ?? null;
  const eventName = firstString(payload.hook_event_name, payload.event, payload.type) ?? "";

  const events: HubEventInput[] = [];
  const candidatePaths = new Set<string>();
  const addCandidates = (paths: string[]) => {
    for (const p of paths) candidatePaths.add(p);
  };

  switch (eventName) {
    case "SessionStart":
    case "session.started": {
      events.push(
        event(
          "session.upsert",
          {
            harness: "codex",
            ...(projectRoot ? { projectRoot } : {}),
            ...(projectName ? { projectName } : {}),
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(firstString(payload.model) ? { model: firstString(payload.model) } : {}),
          },
          at,
          turnId,
        ),
        event("session.status", { status: "running", reason: "session_start" }, at, turnId),
      );
      break;
    }

    case "UserPromptSubmit":
    case "turn.started": {
      const inputMessages = Array.isArray(payload["input-messages"])
        ? (payload["input-messages"] as unknown[]).filter((m): m is string => typeof m === "string")
        : [];
      const prompt = firstString(
        payload.prompt,
        payload.text,
        payload.message,
        inputMessages[inputMessages.length - 1],
      );
      events.push(
        event(
          "turn.user",
          {
            text: prompt ? truncateText(prompt, MAX_INLINE_TEXT_CHARS) : "",
            ...(projectRoot ? { cwd: projectRoot } : {}),
          },
          at,
          turnId,
        ),
        event("session.status", { status: "running", reason: "turn_started" }, at, turnId),
      );
      break;
    }

    case "PreToolUse":
    case "tool.started": {
      const toolName = firstString(payload.tool_name, payload.toolName, payload.name) ?? "unknown";
      const toolUseId = firstString(payload.tool_use_id, payload.toolUseId, payload.call_id, payload.callId);
      const rawInput = payload.tool_input ?? payload.arguments ?? payload.input;
      const touched = extractCandidatePathsFromToolData(rawInput, projectRoot);
      addCandidates(touched);
      events.push(
        event(
          "tool.start",
          {
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ...(rawInput !== undefined ? { toolInput: sanitizeToolInput(rawInput) } : {}),
            ...(touched.length > 0 ? { candidatePaths: touched } : {}),
          },
          at,
          turnId,
        ),
      );
      break;
    }

    case "PermissionRequest":
    case "permission.requested": {
      const toolName = firstString(payload.tool_name, payload.toolName, payload.name) ?? "unknown";
      const toolUseId = firstString(payload.tool_use_id, payload.toolUseId, payload.call_id);
      const requestId = firstString(payload.request_id, payload.requestId, toolUseId) ?? randomUUID();
      const rawInput = payload.tool_input ?? payload.arguments ?? payload.command;
      const message = firstString(payload.message, payload.reason);
      events.push(
        event(
          "permission.requested",
          {
            requestId,
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ...(rawInput !== undefined ? { toolInput: sanitizeToolInput(rawInput) } : {}),
            ...(message ? { message: truncateText(message, MAX_SUMMARY_CHARS) } : {}),
          },
          at,
          turnId,
        ),
        event(
          "session.status",
          { status: "waiting_permission", requestId, waitingFor: toolName },
          at,
          turnId,
        ),
      );
      break;
    }

    case "PostToolUse":
    case "tool.completed": {
      const toolName = firstString(payload.tool_name, payload.toolName, payload.name) ?? "unknown";
      const toolUseId = firstString(payload.tool_use_id, payload.toolUseId, payload.call_id, payload.callId);
      const rawInput = payload.tool_input ?? payload.arguments ?? payload.input;
      const rawOutput = payload.tool_response ?? payload.tool_output ?? payload.output;
      const touched = [
        ...extractCandidatePathsFromToolData(rawInput, projectRoot),
        ...extractCandidatePathsFromToolData(rawOutput, projectRoot),
      ];
      addCandidates(touched);
      const uniqueTouched = [...new Set(touched)];
      const outputSummary = summarizeOutput(rawOutput);
      const isError = Boolean(payload.is_error || payload.ok === false);
      events.push(
        event(
          "tool.end",
          {
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ok: !isError,
            ...(outputSummary ? { outputSummary } : {}),
            ...(uniqueTouched.length > 0 ? { touchedPaths: uniqueTouched } : {}),
          },
          at,
          turnId,
        ),
      );
      break;
    }

    case "agent-turn-complete":
    case "turn.completed":
    case "Stop": {
      const inputMessages = Array.isArray(payload["input-messages"])
        ? (payload["input-messages"] as unknown[]).filter((m): m is string => typeof m === "string")
        : [];
      const lastInput = inputMessages[inputMessages.length - 1];
      if (eventName === "agent-turn-complete" && lastInput && lastInput.trim()) {
        events.push(
          event(
            "turn.user",
            { text: truncateText(lastInput.trim(), MAX_INLINE_TEXT_CHARS) },
            at,
            turnId,
          ),
        );
      }
      const lastAssistant = firstString(
        payload["last-assistant-message"],
        payload.last_assistant_message,
        payload.lastAssistantMessage,
        payload.assistant_message,
      );
      const text = lastAssistant && projectCodexAssistantText(lastAssistant).text;
      if (text) {
        events.push(
          event(
            "turn.assistant",
            { text: truncateText(text, MAX_INLINE_TEXT_CHARS) },
            at,
            turnId,
          ),
        );
      }
      const touched = extractCandidatePathsFromToolData(payload, projectRoot);
      addCandidates(touched);
      const reason = firstString(payload.reason, payload.stop_reason) ?? "turn_complete";
      events.push(
        event("turn.done", { reason }, at, turnId),
        event("session.status", { status: "idle", reason }, at, turnId),
      );
      break;
    }

    case "SessionEnd":
    case "session.ended": {
      const reason = firstString(payload.reason) ?? "session_end";
      events.push(
        event("session.status", { status: "completed", reason }, at, turnId),
      );
      break;
    }

    default:
      break;
  }

  return {
    sessionId,
    harness: "codex",
    ...(projectRoot ? { projectRoot } : {}),
    ...(projectName ? { projectName } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    events,
    candidatePaths: [...candidatePaths],
  };
}

export function normalizeHookPayload(
  envelope: HubHookEnvelope,
  options: NormalizeHookOptions = {},
): HubNormalizedHookResult {
  const harness: HubHookHarness = envelope.harness === "codex" ? "codex" : "claude";
  if (harness === "codex") {
    return normalizeCodexHookPayload(envelope.payload, envelope.sessionId, envelope.receivedAt, options);
  }
  return normalizeClaudeHookPayload(envelope.payload, envelope.sessionId, envelope.receivedAt, options);
}

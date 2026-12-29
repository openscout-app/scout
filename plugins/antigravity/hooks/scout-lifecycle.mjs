#!/usr/bin/env node
/**
 * Cross-ADE lifecycle hook for Scout task coordination across:
 *   - Antigravity   (`SessionStart`, `PreInvocation`, `Stop`)
 *   - Claude Code   (`SessionStart`, `UserPromptSubmit`, `Stop`)
 *   - Codex         (`SessionStart`, `UserPromptSubmit`, `Stop`)
 *   - Cursor        (`sessionStart`, `postToolUse`, `stop`; avoids `beforeSubmitPrompt`)
 *   - Copilot       (`sessionStart`, `userPromptTransformed`, `postToolUse`, `agentStop`)
 *   - Grok Build    (`SessionStart`, `PostToolUse`, `Stop` when `reason === "end_turn"`)
 *   - Kimi Work     (`SessionStart`, `UserPromptSubmit`, `Stop` once per turn)
 *
 * Capabilities:
 * - SessionStart: surfaces active local Scout flights (if any) without noise when idle.
 * - PreInvocation / UserPromptSubmit / postToolUse / userPromptTransformed: surfaces
 *   newly-settled (`completed` / `failed`) flights owned by this session once per flight
 *   so mid-turn or next-turn steps receive receipts immediately.
 * - Stop / stop / agentStop: guards against exiting while an active Scout flight owned
 *   by this session is still running (respects continuation/stop-hook guards so it never loops).
 * Always fails open with `{}` when the local Scout runtime is unreachable.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ACTIVE_STATES = new Set(["queued", "waking", "starting", "running", "active", "waiting", "blocked"]);
export const SETTLED_STATES = new Set(["completed", "failed", "error", "cancelled"]);

const SESSION_FIELDS = [
  "conversationId",
  "conversation_id",
  "sessionId",
  "session_id",
  "threadId",
  "thread_id",
  "chatSessionId",
];

/**
 * Resolves the canonical hook dialect from explicit `--harness <name>`, env, or payload shape.
 *
 * Key harness quirks preserved here:
 * - Cursor: `beforeSubmitPrompt` output never reaches the model; `postToolUse` carries mid-turn
 *   context (`{ additional_context, additionalContext }`) and `stop` returns `{ followup_message }`.
 * - Copilot: `userPromptSubmitted` is dropped; `sessionStart` with `initialPrompt` only registers
 *   (its `additionalContext` is lost on resume) so messages wait for `userPromptTransformed`
 *   (`{ modifiedTransformedPrompt }`), and `agentStop` returns `{ decision: "block", reason }`.
 * - Antigravity: `PreInvocation` injects mid-turn context via `injectSteps`, and `Stop` returns
 *   `{ decision: "continue", reason }`.
 * - Grok: `SessionStart` output is not passed to the model, and `Stop` also fires on close
 *   (`reason` `"channel_closed"` / `"shutdown"` vs `"end_turn"`).
 * - Kimi: `Stop` answers `permissionDecision: "deny"`, and ignores `Stop` when `stop_hook_active` is true.
 */
export function detectHookDialect(input = {}, explicitHarness = "", env = process.env) {
  const hint = String(explicitHarness || env.OPENSCOUT_HOOK_HARNESS || "").trim().toLowerCase();
  if (hint === "antigravity" || hint === "agy") return "antigravity";
  if (hint === "cursor") return "cursor";
  if (hint === "copilot") return "copilot";
  if (hint === "grok" || hint === "grok-build") return "grok";
  if (hint === "kimi" || hint === "kimi-work") return "kimi";
  if (hint === "claude" || hint === "claude-code" || hint === "codex") return "claude-code";

  const rawEvent = String(input.hookEventName ?? input.hook_event_name ?? "");
  if (rawEvent === "userPromptTransformed" || rawEvent === "agentStop" || typeof input.transformedPrompt === "string") {
    return "copilot";
  }
  if (rawEvent === "sessionStart" || rawEvent === "postToolUse" || rawEvent === "stop" || Array.isArray(input.workspace_roots)) {
    return "cursor";
  }
  if (typeof input.hookEventName === "string" && typeof input.hook_event_name !== "string") {
    return "antigravity";
  }
  if (rawEvent === "PreInvocation" || Array.isArray(input.workspacePaths)) {
    return "antigravity";
  }
  return "claude-code";
}

export function normalizeHookEvent(rawEvent, dialect) {
  const ev = String(rawEvent ?? "");
  if (ev === "SessionStart" || ev === "sessionStart") return "SessionStart";
  if (
    ev === "PreInvocation" ||
    ev === "UserPromptSubmit" ||
    ev === "userPromptTransformed" ||
    ev === "postToolUse" ||
    (ev === "PostToolUse" && dialect === "grok")
  ) {
    return "MidTurn";
  }
  if (ev === "Stop" || ev === "stop" || ev === "agentStop") return "Stop";
  return "";
}

export function extractSessionId(input = {}, env = process.env) {
  for (const field of SESSION_FIELDS) {
    const val = input[field];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  for (const envKey of [
    "ANTIGRAVITY_CONVERSATION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "KIMI_CODE_SESSION_ID",
  ]) {
    const val = env[envKey];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export function extractWorkspaceRoot(input = {}) {
  if (typeof input.cwd === "string" && input.cwd.trim()) return input.cwd.trim();
  for (const listKey of ["workspace_roots", "workspacePaths"]) {
    const list = input[listKey];
    if (Array.isArray(list)) {
      const first = list.find((item) => typeof item === "string" && item.trim());
      if (first) return first.trim();
    }
  }
  return "";
}

/**
 * Returns true when a hook invocation must NOT consume or emit context because the
 * host drops that event's output in this state.
 */
export function hookLeavesContext(dialect, rawEvent, input = {}) {
  const ev = String(rawEvent ?? "");
  if (ev === "beforeSubmitPrompt" || ev === "userPromptSubmitted") return true;
  if ((dialect === "cursor" || dialect === "copilot") && ev === "sessionStart") {
    if (typeof input.initialPrompt === "string" && input.initialPrompt.trim() !== "") {
      return true;
    }
  }
  if (dialect === "grok") {
    if (ev === "SessionStart") return true;
    if (ev === "Stop" && typeof input.reason === "string" && input.reason !== "end_turn") return true;
  }
  if (dialect === "kimi" && ev === "Stop" && input.stop_hook_active === true) {
    return true;
  }
  return false;
}

export function formatContextResponse(dialect, rawEvent, message, input = {}) {
  if (!message) return {};
  if (dialect === "antigravity") {
    return {
      injectSteps: [{ systemMessage: { systemMessage: message } }],
    };
  }
  if (dialect === "copilot" && rawEvent === "userPromptTransformed") {
    const base = String(input.transformedPrompt ?? input.prompt ?? "");
    return {
      modifiedTransformedPrompt: base ? `${base}\n\n${message}` : message,
    };
  }
  if (dialect === "cursor" || dialect === "copilot") {
    return {
      additional_context: message,
      additionalContext: message,
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: String(rawEvent || "SessionStart"),
      additionalContext: message,
    },
  };
}

export function formatStopResponse(dialect, reason) {
  if (!reason) return {};
  if (dialect === "antigravity") {
    return { decision: "continue", reason };
  }
  if (dialect === "cursor") {
    return { followup_message: reason };
  }
  if (dialect === "kimi") {
    return {
      hookSpecificOutput: {
        hookEventName: "Stop",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  }
  return { decision: "block", reason };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function fetchFlightsPayload(brokerUrl, query = "active=1") {
  const fixturePath = process.env.OPENSCOUT_HOOK_SNAPSHOT_FILE;
  if (fixturePath) {
    try {
      return JSON.parse(readFileSync(fixturePath, "utf8"));
    } catch {
      return null;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`${brokerUrl.replace(/\/$/, "")}/v1/flights?${query}`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function flightsListFrom(payload) {
  const rawFlights = payload?.flights;
  const flights = Array.isArray(rawFlights)
    ? rawFlights
    : rawFlights && typeof rawFlights === "object"
      ? Object.values(rawFlights)
      : [];
  return flights.filter(Boolean);
}

export function activeFlightsFrom(payload) {
  return flightsListFrom(payload).filter((f) => ACTIVE_STATES.has(String(f.state ?? "").toLowerCase()));
}

export function settledFlightsFrom(payload) {
  return flightsListFrom(payload).filter((f) => SETTLED_STATES.has(String(f.state ?? "").toLowerCase()));
}

export function ownedByConversation(flight, conversationId) {
  if (!conversationId) return false;
  const meta = flight?.metadata ?? {};
  return (
    meta.replyToSessionId === conversationId ||
    meta.antigravityConversationId === conversationId ||
    meta.claudeSessionId === conversationId ||
    meta.codexThreadId === conversationId ||
    meta.cursorSessionId === conversationId ||
    meta.requesterSessionId === conversationId
  );
}

function seenCacheFile(conversationId, cacheDir) {
  const base = cacheDir || process.env.OPENSCOUT_HOOK_SEEN_DIR || join(tmpdir(), "openscout-hook-seen");
  const digest = createHash("sha256").update(conversationId).digest("hex").slice(0, 20);
  return join(base, `${digest}.json`);
}

function claimUnseenSettledFlights(flights, conversationId, cacheDir) {
  if (!conversationId || flights.length === 0) return [];
  const file = seenCacheFile(conversationId, cacheDir);
  let seen = new Set();
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) seen = new Set(parsed.filter((id) => typeof id === "string"));
    }
  } catch {
    seen = new Set();
  }
  const fresh = flights.filter((f) => typeof f.id === "string" && f.id && !seen.has(f.id));
  if (fresh.length === 0) return [];
  for (const f of fresh) seen.add(f.id);
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify([...seen].slice(-200)), "utf8");
  } catch {
    // Non-fatal cache write failure.
  }
  return fresh;
}

function parseExplicitHarnessArg(argv = process.argv) {
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--harness" && typeof argv[i + 1] === "string") {
      return argv[i + 1];
    }
    if (typeof argv[i] === "string" && argv[i].startsWith("--harness=")) {
      return argv[i].slice("--harness=".length);
    }
  }
  return "";
}

export async function evaluateLifecycleHook(input, options = {}) {
  const env = options.env ?? process.env;
  const dialect = detectHookDialect(input, options.explicitHarness ?? "", env);
  const rawEvent = String(input.hookEventName ?? input.hook_event_name ?? options.rawEvent ?? "");
  if (hookLeavesContext(dialect, rawEvent, input)) {
    return {};
  }

  const phase = normalizeHookEvent(rawEvent, dialect);
  const conversationId = extractSessionId(input, env);
  const brokerUrl = env.OPENSCOUT_BROKER_URL || "http://127.0.0.1:65535";
  const fetchFlights = options.fetchFlights ?? ((query) => fetchFlightsPayload(brokerUrl, query));

  if (phase === "SessionStart") {
    const payload = await fetchFlights("active=1");
    if (!payload) return {};
    const active = activeFlightsFrom(payload);
    if (active.length === 0) return {};
    const summary = active
      .slice(0, 5)
      .map((f) => `${f.id} (${f.state} -> ${f.targetAgentId ?? "agent"})`)
      .join(", ");
    const msg = `Scout runtime active (${active.length} live flight${active.length === 1 ? "" : "s"}: ${summary}). Use \`artifact_view\` to open the Scout side pane or \`flight_get\` to inspect a flight.`;
    return formatContextResponse(dialect, rawEvent, msg, input);
  }

  if (phase === "MidTurn") {
    if (!conversationId) return {};
    const payload = await fetchFlights("limit=25");
    if (!payload) return {};
    const settledOwned = settledFlightsFrom(payload).filter((f) => ownedByConversation(f, conversationId));
    const unseen = claimUnseenSettledFlights(settledOwned, conversationId, options.seenCacheDir);
    if (unseen.length === 0) return {};
    const lines = unseen.slice(0, 5).map((f) => {
      const target = f.targetAgentId ?? "agent";
      const preview = typeof f.summary === "string" && f.summary.trim()
        ? `: ${f.summary.trim().replace(/\s+/g, " ").slice(0, 140)}`
        : "";
      return `${f.id} (${f.state} from ${target}${preview})`;
    });
    const msg = `Scout flight update for this session: ${lines.join("; ")}. Call \`flight_get\` for the full receipt if needed.`;
    return formatContextResponse(dialect, rawEvent, msg, input);
  }

  if (phase === "Stop") {
    if (dialect === "antigravity") {
      if (input.continuationActive === true || input.terminationReason !== "NO_TOOL_CALL") {
        return {};
      }
    } else if (input.stop_hook_active === true) {
      return {};
    }
    const payload = await fetchFlights("active=1");
    if (!payload) return {};
    const ownedActive = activeFlightsFrom(payload).filter((f) => ownedByConversation(f, conversationId));
    if (ownedActive.length === 0) return {};
    const ids = ownedActive.map((f) => `${f.id} (${f.state})`).join(", ");
    const reason = `Scout flight(s) started by this session are still active: ${ids}. Check \`flight_get\` or \`wait\` so you don't drop their result.`;
    return formatStopResponse(dialect, reason);
  }

  return {};
}

async function main() {
  const input = await readStdin();
  const explicitHarness = parseExplicitHarnessArg(process.argv);
  const response = await evaluateLifecycleHook(input, { explicitHarness });
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}

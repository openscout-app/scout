// Harness-neutral session input port contract, route-to-capabilities projection,
// and private local blind-transcript confirmation helper.
//
// Blind transcript matching lives strictly here on the local host — never in
// the shared browser/cloud journal protocol — because only a local host writing
// keystrokes into an external CLI needs post-offset transcript verification.

import { readFile } from "node:fs/promises";
import {
  createHistorySessionSnapshot,
  type SubmissionIntent,
  type SubmitResult,
  type UserMessage,
} from "@openscout/agent-sessions";
import {
  narrowSessionSteering,
  sessionSteeringCeilingFor,
  type SessionInputCapabilities,
  type SessionInputCorrelation,
  type SessionInputTurnState,
  type SessionSteeringCapability,
} from "@openscout/protocol";
import type { SessionInputRoute } from "./session-input-route.js";

// ---------------------------------------------------------------------------
// Uniform SessionInputPort
// ---------------------------------------------------------------------------

export interface SessionInputTarget {
  /** Native session ID (not a Scout agent handle or card ID). */
  sessionId: string;
  harness: string;
}

export interface SessionInputSubmit {
  clientMessageId: string;
  text: string;
  intent: SubmissionIntent;
}

/**
 * Uniform top-level input port implemented by every transport owner (owned
 * runtime, loaded Codex daemon, Claude channel, T3, local PTY host, GUI app,
 * or future cloud sandbox). Harness-specific quirks live strictly behind this
 * interface.
 */
export interface SessionInputPort {
  readonly id: string;
  inspect(target: SessionInputTarget): Promise<SessionInputCapabilities>;
  submit(target: SessionInputTarget, input: SessionInputSubmit): Promise<SubmitResult>;
}

// ---------------------------------------------------------------------------
// Route -> SessionInputCapabilities (uniform, harness-neutral projection)
// ---------------------------------------------------------------------------

function routeTurnState(route: SessionInputRoute): SessionInputTurnState {
  if (route.kind === "answer_gate") return "blocked";
  if (route.kind === "resume") return "stopped";
  switch (route.activity) {
    case "idle":
      return "idle";
    case "busy":
      return "busy";
    case "waiting":
      return "blocked";
    default:
      return "unknown";
  }
}

function routePortSteering(route: SessionInputRoute): SessionSteeringCapability {
  if (route.kind !== "live_direct" && route.kind !== "gui_app") return "none";
  if (route.canSteerWhileBusy) return "inject";
  if (route.canQueue) return "queue";
  return "none";
}

function routeCorrelation(route: SessionInputRoute): SessionInputCorrelation {
  // Only Scout-owned live direct runtimes carry clientMessageId end-to-end;
  // external daemons, channels, PTYs, and GUI apps correlate via transcript.
  if (route.kind === "live_direct" && route.via === "runtime") {
    return "id";
  }
  return "text";
}

/**
 * Project a probed `SessionInputRoute` into the uniform `SessionInputCapabilities`
 * contract, narrowing steering against the harness's static ceiling while
 * honoring verified mid-turn injection transports (such as a live Claude
 * Channel MCP connection).
 * `via` is included strictly for operator display; consumers never branch on it.
 */
export function capabilitiesFromInputRoute(
  harness: string,
  route: SessionInputRoute,
): SessionInputCapabilities {
  const turn = routeTurnState(route);
  const accept = route.kind !== "handoff_only" && route.kind !== "answer_gate";
  const normalizedHarness = harness.trim().toLowerCase();
  const baseCeiling = sessionSteeringCeilingFor(normalizedHarness);
  // A live Claude Channel MCP socket delivers mid-turn notifications natively
  // even though Claude's static stream-json ceiling is "queue".
  const ceiling = normalizedHarness === "claude"
    && route.kind === "live_direct"
    && route.via === "claude-channel"
    ? "inject"
    : baseCeiling;
  const rawSteering = routePortSteering(route);
  const steering = accept ? narrowSessionSteering(rawSteering, ceiling) : "none";
  return {
    accept,
    steering,
    correlation: routeCorrelation(route),
    turn,
    ...(route.reason ? { reason: route.reason } : {}),
    ...(route.via ? { via: route.via } : {}),
  };
}

// ---------------------------------------------------------------------------
// Private local blind transcript matcher (strictly after pre-send byte offset)
// ---------------------------------------------------------------------------

export function normalizeBlindPromptWords(text: string): string {
  return text.split(/\s+/u).filter(Boolean).join(" ");
}

export interface FindBlindUserMessageOptions {
  /** Transcript file path (used to infer adapter when `adapterType` is omitted). */
  transcriptPath: string;
  /** Raw UTF-8 transcript contents. */
  content: string;
  /** Pre-send UTF-8 byte offset captured via `stat(path).size` before writing bytes. */
  afterByteOffset: number;
  /** Submitted operator prompt text to match (normalized by whitespace collapse). */
  expectedBody: string;
  /** Exact rich-text rendering verified before submission. */
  alternateBody?: string;
  /** Optional explicit history adapter type (`"codex" | "claude-code" | "pi"`). */
  adapterType?: string;
}

/**
 * Inspect ONLY the bytes appended after `afterByteOffset` for a parsed
 * `UserMessage` matching `expectedBody`. Never scans earlier bytes, so a
 * missing or lagging transcript can never falsely match an older prompt.
 */
export function findBlindUserMessageAfterOffset(
  options: FindBlindUserMessageOptions,
): UserMessage | null {
  const expected = normalizeBlindPromptWords(options.expectedBody);
  const alternate = options.alternateBody ? normalizeBlindPromptWords(options.alternateBody) : undefined;
  const matches = (words: string) => words === expected || words === alternate;
  if (!expected || options.afterByteOffset < 0) return null;

  const fullBuffer = Buffer.from(options.content, "utf8");
  if (fullBuffer.byteLength <= options.afterByteOffset) return null;

  const appended = fullBuffer.subarray(options.afterByteOffset).toString("utf8");
  if (!appended.trim()) return null;

  try {
    const replay = createHistorySessionSnapshot({
      path: options.transcriptPath,
      content: appended,
      adapterType: options.adapterType,
    });
    for (const message of replay.snapshot.messages ?? []) {
      if (matches(normalizeBlindPromptWords(message.text))) {
        return message;
      }
    }
  } catch {
    // Unsupported or partial JSONL line still being written — try fallback scan below.
  }

  // Fallback for partial/envelope-less Codex rollout fragments (e.g. `{ payload: { type: "user_message", message } }`).
  let lineOffset = options.afterByteOffset;
  for (const line of appended.split("\n")) {
    const byteLen = Buffer.byteLength(line, "utf8") + 1;
    if (line.includes('"user"') || line.includes('"user_message"')) {
      try {
        const parsed = JSON.parse(line) as {
          payload?: { id?: string; role?: string; type?: string; message?: string; content?: Array<{ text?: string }> };
        };
        const payload = parsed?.payload;
        const said = payload?.type === "user_message"
          ? payload.message ?? ""
          : payload?.role === "user"
            ? (payload.content ?? []).map((part) => part.text ?? "").join(" ")
            : "";
        if (said && matches(normalizeBlindPromptWords(said))) {
          return {
            id: typeof payload?.id === "string" && payload.id.trim() ? payload.id.trim() : `user:${lineOffset}`,
            sessionId: options.transcriptPath,
            turnId: null,
            index: 0,
            at: Date.now(),
            placement: "opens_turn",
            text: said.trim(),
          };
        }
      } catch {
        // Line still being written.
      }
    }
    lineOffset += byteLen;
  }

  return null;
}

export interface WaitForBlindUserMessageOptions {
  transcriptPath: string;
  afterByteOffset: number;
  expectedBody: string;
  /** Exact rich-text rendering verified before submission. */
  alternateBody?: string;
  adapterType?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  readTranscript?: (path: string) => Promise<string>;
}

const DEFAULT_BLIND_CONFIRM_TIMEOUT_MS = 8_000;
const DEFAULT_BLIND_POLL_INTERVAL_MS = 250;

/**
 * Poll a local transcript file strictly after `afterByteOffset` until the
 * harness records the submitted user prompt (or `timeoutMs` expires).
 */
export async function waitForBlindUserMessage(
  options: WaitForBlindUserMessageOptions,
): Promise<UserMessage | null> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BLIND_CONFIRM_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_BLIND_POLL_INTERVAL_MS;
  const readTranscript = options.readTranscript ?? ((path: string) => readFile(path, "utf8"));
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const content = await readTranscript(options.transcriptPath).catch(() => "");
    if (content) {
      const matched = findBlindUserMessageAfterOffset({
        transcriptPath: options.transcriptPath,
        content,
        afterByteOffset: options.afterByteOffset,
        expectedBody: options.expectedBody,
        alternateBody: options.alternateBody,
        adapterType: options.adapterType,
      });
      if (matched) return matched;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

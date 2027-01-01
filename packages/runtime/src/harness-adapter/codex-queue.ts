/**
 * Protocol-tier thread queueing for Codex Desktop / ChatGPT.app (`codex queue`).
 *
 * `codex queue --thread <threadId> --message <text>` appends directly to Codex's
 * local SQLite thread queue (`$CODEX_HOME/queue_1.sqlite`). The desktop app
 * drains queued prompts automatically as soon as the thread becomes idle —
 * requiring zero Accessibility permissions, zero window focus changes, and no
 * Scout Computer GUI keystrokes.
 */

import { listExecutableCodexCandidates } from "@openscout/agent-sessions/codex-executable";
import { execSystemFile } from "../system-probes/exec.js";

const SAFE_CODEX_THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const CODEX_QUEUE_TIMEOUT_MS = 15_000;
const WINDOWS_BATCH_RE = /\.(?:cmd|bat)$/i;

export interface CodexQueueOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly candidates?: readonly string[];
  readonly exec?: (
    command: string,
    args: string[],
    options: { timeoutMs: number; maxStdoutBytes: number; env?: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
}

export type CodexQueueResult =
  | { readonly ok: true; readonly binary: string }
  | {
      readonly ok: false;
      readonly code: "invalid_thread_id" | "empty_message" | "binary_not_found" | "queue_failed";
      readonly message: string;
    };

export function selectSafeCodexQueueBinary(options: CodexQueueOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const raw = options.candidates ?? listExecutableCodexCandidates(options.env ?? process.env);
  for (const candidate of raw) {
    if (!candidate || candidate === "codex") continue;
    // Never execute .cmd/.bat on Windows (requires a shell; CVE-2024-27980).
    if (platform === "win32" && WINDOWS_BATCH_RE.test(candidate)) continue;
    return candidate;
  }
  if (raw.includes("codex") && platform !== "win32") {
    return "codex";
  }
  return null;
}

export async function queueCodexThreadMessage(
  threadId: string,
  body: string,
  options: CodexQueueOptions = {},
): Promise<CodexQueueResult> {
  const cleanThread = threadId.trim();
  if (!SAFE_CODEX_THREAD_RE.test(cleanThread)) {
    return {
      ok: false,
      code: "invalid_thread_id",
      message: "Invalid Codex thread identifier.",
    };
  }
  const cleanBody = body.trim();
  if (!cleanBody) {
    return {
      ok: false,
      code: "empty_message",
      message: "Cannot queue an empty message.",
    };
  }

  const binary = selectSafeCodexQueueBinary(options);
  if (!binary) {
    return {
      ok: false,
      code: "binary_not_found",
      message: "No local `codex` binary was found to queue the thread message.",
    };
  }

  const run = options.exec ?? execSystemFile;
  try {
    await run(
      binary,
      ["queue", "--thread", cleanThread, "--message", body],
      {
        timeoutMs: CODEX_QUEUE_TIMEOUT_MS,
        maxStdoutBytes: 64 * 1024,
        ...(options.env ? { env: options.env } : {}),
      },
    );
    return { ok: true, binary };
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message?: string };
    const detail = String(err?.stderr || err?.stdout || err?.message || "codex queue failed")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
    return {
      ok: false,
      code: "queue_failed",
      message: detail || "codex queue command failed.",
    };
  }
}

/**
 * Helpers `scout -p` used when it spawned `claude -p` and `codex exec` itself.
 * `runOneShotPrompt` now goes through agent-sessions' `run()` and no longer
 * calls these. They stay exported, unchanged, for one release so callers of
 * `@openscout/runtime/harnesses` keep working.
 */

import type { OneShotAccess, OneShotPromptUsage } from "./one-shot-prompt.js";

const READ_TOOLS = "Read,Grep,Glob";

/** @deprecated `runOneShotPrompt` no longer builds CLI arguments. Use agent-sessions' `run()`. Removed in the next release. */
export function buildClaudeOneShotArgs(input: { model: string; access: OneShotAccess; system?: string | null; effort?: string | null }): string[] {
  return [
    "-p",
    "--model", input.model,
    "--output-format", "json",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--tools", input.access === "read" ? READ_TOOLS : "",
    ...(input.access === "read" ? ["--allowedTools", READ_TOOLS] : []),
    ...(input.system ? ["--system-prompt", input.system] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
  ];
}

/** @deprecated `runOneShotPrompt` no longer builds CLI arguments. Use agent-sessions' `run()`. Removed in the next release. */
export function buildCodexOneShotArgs(input: { model: string; cwd: string; outFile: string; effort?: string | null }): string[] {
  return [
    "exec",
    "--skip-git-repo-check",
    "--sandbox", "read-only",
    "--ephemeral",
    "--model", input.model,
    ...(input.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(input.effort)}`] : []),
    "--cd", input.cwd,
    "--output-last-message", input.outFile,
    "-",
  ];
}

function tail(text: string): string {
  const line = text.trim().split("\n").filter(Boolean).slice(-3).join(" ");
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** @deprecated `runOneShotPrompt` no longer parses `claude -p` output. Use agent-sessions' `run()`. Removed in the next release. */
export function parseClaudeOneShotOutput(stdout: string): { text: string; usage: OneShotPromptUsage | null } | { error: string } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { error: tail(stdout) || "no result" };
  }
  if (parsed.is_error || typeof parsed.result !== "string") {
    return { error: typeof parsed.result === "string" && parsed.result ? tail(parsed.result) : String(parsed.subtype ?? "no result") };
  }
  const u = parsed.usage as Record<string, unknown> | undefined;
  const cost = parsed.total_cost_usd;
  return {
    text: parsed.result,
    usage: u ? {
      inputTokens: count(u.input_tokens) + count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens),
      outputTokens: count(u.output_tokens),
      costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
    } : null,
  };
}

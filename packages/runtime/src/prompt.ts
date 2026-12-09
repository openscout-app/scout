/**
 * `scout -p`: one prompt, one answer, through the operator's own coding agents, Claude Code or
 * Codex, by agent-sessions' `run()`. Nothing is stored: no Scout record,
 * no harness session. The harness that runs pays from its own plan.
 *
 * Access is narrow by default. `none` gives the model no tools and an empty
 * scratch folder. `read` lets it read one folder, read-only. Nothing here
 * can write; work that edits files goes through `scout ask`.
 */

import { resolve } from "node:path";

import { normalizeCodexModelValue, run } from "@openscout/agent-sessions/local";

import type { RuntimeEnv } from "./portable-types.js";

export const PROMPT_SCHEMA = "scout.prompt/v1";
export const PROMPT_HARNESSES = ["claude", "codex"] as const;
export type PromptHarness = typeof PROMPT_HARNESSES[number];
export const PROMPT_ACCESS = ["none", "read"] as const;
export type PromptAccess = typeof PROMPT_ACCESS[number];

/** Mid-tier models: quick enough for a single prompt, able enough for most asks. */
export const PROMPT_DEFAULT_MODELS: Record<PromptHarness, string> = {
  claude: "sonnet",
  codex: "gpt-6-luna",
};
export const PROMPT_TIMEOUT_MS = 180_000;

export type PromptInput = {
  prompt: string;
  /** Replaces the harness system prompt (Claude) or leads the prompt (Codex). */
  system?: string | null;
  /** Pin one harness; no fallback then. Omitted: `order`, then the other. */
  harness?: PromptHarness | null;
  /** Model id or shorthand (`sonnet`, `astra`, `5.5`). A model implies its harness. */
  model?: string | null;
  /** Reasoning effort (`low` … `max`; Codex also `ultra`). Omitted: the harness default. */
  effort?: string | null;
  access?: PromptAccess;
  /** The folder `read` access may read. Defaults to the process cwd. */
  cwd?: string;
  /** Harness order to try when none is pinned, most room first. */
  order?: readonly PromptHarness[];
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: RuntimeEnv;
};

export type PromptUsage = { inputTokens: number; outputTokens: number; costUsd: number | null };
export type PromptAttempt = { harness: PromptHarness; error: string };
export type PromptResult = {
  schema: typeof PROMPT_SCHEMA;
  text: string;
  harness: PromptHarness;
  model: string;
  access: PromptAccess;
  durationMs: number;
  usage: PromptUsage | null;
  /** Harnesses tried before this one, and why each failed. */
  fallbacks: PromptAttempt[];
};

export class PromptError extends Error {
  constructor(message: string, readonly attempts: PromptAttempt[]) {
    super(message);
    this.name = "PromptError";
  }
}

/** The harness a model name belongs to, or null when the name does not say. */
export function harnessForModel(model: string | null | undefined): PromptHarness | null {
  const value = model?.trim().toLowerCase();
  if (!value) return null;
  if (/^(claude|opus|sonnet|haiku|fable)\b/u.test(value)) return "claude";
  if (/^(gpt|codex|astra|luna|sol|o\d)\b/u.test(value) || /^\d+(\.\d+)*\b/u.test(value)) return "codex";
  return null;
}

export function resolvePromptModel(harness: PromptHarness, model: string | null | undefined): string {
  const trimmed = model?.trim();
  if (!trimmed) return PROMPT_DEFAULT_MODELS[harness];
  return harness === "codex" ? normalizeCodexModelValue(trimmed) ?? trimmed : trimmed;
}

/** Which harnesses to try, in order. A pinned harness or a model's harness is tried alone. */
export function planPromptHarnesses(input: Pick<PromptInput, "harness" | "model" | "order">): PromptHarness[] {
  const pinned = input.harness ?? harnessForModel(input.model);
  if (input.harness && input.model) {
    const implied = harnessForModel(input.model);
    if (implied && implied !== input.harness) {
      throw new PromptError(`model ${input.model} is a ${implied} model, not ${input.harness}`, []);
    }
  }
  if (pinned) return [pinned];
  const order = (input.order ?? []).filter((harness): harness is PromptHarness => PROMPT_HARNESSES.includes(harness));
  return [...new Set([...order, ...PROMPT_HARNESSES])];
}

type Attempt = { text: string; model: string; usage: PromptUsage | null };
type Run = typeof run;

/** One harness, one answer, through agent-sessions' `run()`. */
async function runHarness(
  runTurn: Run,
  harness: PromptHarness,
  input: PromptInput,
  model: string,
  access: PromptAccess,
  env: RuntimeEnv,
  timeoutMs: number,
): Promise<Attempt> {
  const result = await runTurn({
    harness,
    input: input.prompt,
    ...(input.system ? { systemPrompt: input.system } : {}),
    model,
    ...(input.effort ? { effort: input.effort } : {}),
    // `none` is the least a harness allows, in a scratch folder: no tools for
    // Claude, a read-only sandbox over that empty folder for Codex.
    tools: access === "read" ? "read" : "least",
    ...(access === "read" ? { cwd: resolve(input.cwd ?? process.cwd()) } : {}),
    env,
    timeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const usage = result.usage;
  return {
    text: result.text,
    model,
    usage: usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)
      ? { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, costUsd: usage.costUsd ?? null }
      : null,
  };
}

/** One prompt, one answer. Tries the planned harnesses in order until one answers. */
export async function runPrompt(
  input: PromptInput,
  dependencies: { run?: Run } = {},
): Promise<PromptResult> {
  if (!input.prompt.trim()) throw new PromptError("prompt is empty", []);
  const access = input.access ?? "none";
  if (!PROMPT_ACCESS.includes(access)) throw new PromptError(`unknown access: ${access} (none or read)`, []);
  const env = input.env ?? process.env;
  const timeoutMs = input.timeoutMs ?? PROMPT_TIMEOUT_MS;
  const plan = planPromptHarnesses(input);
  const fallbacks: PromptAttempt[] = [];
  const started = Date.now();
  for (const harness of plan) {
    if (input.signal?.aborted) break;
    const model = resolvePromptModel(harness, input.model);
    try {
      const result = await runHarness(dependencies.run ?? run, harness, input, model, access, env, timeoutMs);
      return { schema: PROMPT_SCHEMA, text: result.text, harness, model: result.model, access,
        durationMs: Date.now() - started, usage: result.usage, fallbacks };
    } catch (error) {
      fallbacks.push({ harness, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const detail = fallbacks.map(attempt => `${attempt.harness}: ${attempt.error}`).join("; ");
  throw new PromptError(detail || "cancelled", fallbacks);
}

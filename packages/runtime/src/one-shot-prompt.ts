/**
 * One-shot prompts through the operator's own coding agents, Claude Code or
 * Codex, by agent-sessions' `complete()`. Nothing is stored: no Scout record,
 * no harness session. The harness that runs pays from its own plan.
 *
 * Access is narrow by default. `none` gives the model no tools and an empty
 * scratch folder. `read` lets it read one folder, read-only. Nothing here
 * can write; work that edits files goes through `scout ask`.
 */

import { resolve } from "node:path";

import { complete, normalizeCodexModelValue } from "@openscout/agent-sessions/local";

import type { RuntimeEnv } from "./portable-types.js";

export const ONE_SHOT_PROMPT_SCHEMA = "scout.prompt/v1";
export const ONE_SHOT_HARNESSES = ["claude", "codex"] as const;
export type OneShotHarness = typeof ONE_SHOT_HARNESSES[number];
export const ONE_SHOT_ACCESS = ["none", "read"] as const;
export type OneShotAccess = typeof ONE_SHOT_ACCESS[number];

/** Mid-tier models: quick enough for a one-shot, able enough for most asks. */
export const ONE_SHOT_DEFAULT_MODELS: Record<OneShotHarness, string> = {
  claude: "sonnet",
  codex: "gpt-6-luna",
};
export const ONE_SHOT_DEFAULT_TIMEOUT_MS = 180_000;

export type OneShotPromptInput = {
  prompt: string;
  /** Replaces the harness system prompt (Claude) or leads the prompt (Codex). */
  system?: string | null;
  /** Pin one harness; no fallback then. Omitted: `order`, then the other. */
  harness?: OneShotHarness | null;
  /** Model id or shorthand (`sonnet`, `astra`, `5.5`). A model implies its harness. */
  model?: string | null;
  /** Reasoning effort (`low` … `max`; Codex also `ultra`). Omitted: the harness default. */
  effort?: string | null;
  access?: OneShotAccess;
  /** The folder `read` access may read. Defaults to the process cwd. */
  cwd?: string;
  /** Harness order to try when none is pinned, most room first. */
  order?: readonly OneShotHarness[];
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: RuntimeEnv;
};

export type OneShotPromptUsage = { inputTokens: number; outputTokens: number; costUsd: number | null };
export type OneShotPromptAttempt = { harness: OneShotHarness; error: string };
export type OneShotPromptResult = {
  schema: typeof ONE_SHOT_PROMPT_SCHEMA;
  text: string;
  harness: OneShotHarness;
  model: string;
  access: OneShotAccess;
  durationMs: number;
  usage: OneShotPromptUsage | null;
  /** Harnesses tried before this one, and why each failed. */
  fallbacks: OneShotPromptAttempt[];
};

export class OneShotPromptError extends Error {
  constructor(message: string, readonly attempts: OneShotPromptAttempt[]) {
    super(message);
    this.name = "OneShotPromptError";
  }
}

/** The harness a model name belongs to, or null when the name does not say. */
export function oneShotHarnessForModel(model: string | null | undefined): OneShotHarness | null {
  const value = model?.trim().toLowerCase();
  if (!value) return null;
  if (/^(claude|opus|sonnet|haiku|fable)\b/u.test(value)) return "claude";
  if (/^(gpt|codex|astra|luna|sol|o\d)\b/u.test(value) || /^\d+(\.\d+)*\b/u.test(value)) return "codex";
  return null;
}

export function normalizeOneShotModel(harness: OneShotHarness, model: string | null | undefined): string {
  const trimmed = model?.trim();
  if (!trimmed) return ONE_SHOT_DEFAULT_MODELS[harness];
  return harness === "codex" ? normalizeCodexModelValue(trimmed) ?? trimmed : trimmed;
}

/** Which harnesses to try, in order. A pinned harness or a model's harness is tried alone. */
export function planOneShotHarnesses(input: Pick<OneShotPromptInput, "harness" | "model" | "order">): OneShotHarness[] {
  const pinned = input.harness ?? oneShotHarnessForModel(input.model);
  if (input.harness && input.model) {
    const implied = oneShotHarnessForModel(input.model);
    if (implied && implied !== input.harness) {
      throw new OneShotPromptError(`model ${input.model} is a ${implied} model, not ${input.harness}`, []);
    }
  }
  if (pinned) return [pinned];
  const order = (input.order ?? []).filter((harness): harness is OneShotHarness => ONE_SHOT_HARNESSES.includes(harness));
  return [...new Set([...order, ...ONE_SHOT_HARNESSES])];
}

type Attempt = { text: string; model: string; usage: OneShotPromptUsage | null };
type Complete = typeof complete;

/** One harness, one answer, through agent-sessions' one-shot call. */
async function runHarness(
  run: Complete,
  harness: OneShotHarness,
  input: OneShotPromptInput,
  model: string,
  access: OneShotAccess,
  env: RuntimeEnv,
  timeoutMs: number,
): Promise<Attempt> {
  const result = await run({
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
export async function runOneShotPrompt(
  input: OneShotPromptInput,
  dependencies: { complete?: Complete } = {},
): Promise<OneShotPromptResult> {
  if (!input.prompt.trim()) throw new OneShotPromptError("prompt is empty", []);
  const access = input.access ?? "none";
  if (!ONE_SHOT_ACCESS.includes(access)) throw new OneShotPromptError(`unknown access: ${access} (none or read)`, []);
  const env = input.env ?? process.env;
  const timeoutMs = input.timeoutMs ?? ONE_SHOT_DEFAULT_TIMEOUT_MS;
  const plan = planOneShotHarnesses(input);
  const fallbacks: OneShotPromptAttempt[] = [];
  const started = Date.now();
  for (const harness of plan) {
    if (input.signal?.aborted) break;
    const model = normalizeOneShotModel(harness, input.model);
    try {
      const result = await runHarness(dependencies.complete ?? complete, harness, input, model, access, env, timeoutMs);
      return { schema: ONE_SHOT_PROMPT_SCHEMA, text: result.text, harness, model: result.model, access,
        durationMs: Date.now() - started, usage: result.usage, fallbacks };
    } catch (error) {
      fallbacks.push({ harness, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const detail = fallbacks.map(attempt => `${attempt.harness}: ${attempt.error}`).join("; ");
  throw new OneShotPromptError(detail || "cancelled", fallbacks);
}

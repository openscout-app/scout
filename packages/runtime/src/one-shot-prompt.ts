/**
 * One-shot prompts through the operator's own coding-agent CLIs: Claude Code
 * (`claude -p`) or Codex (`codex exec`). Nothing is stored: no Scout record,
 * no harness session. The CLI that runs pays from its own plan.
 *
 * Access is narrow by default. `none` gives the model no tools and an empty
 * scratch folder. `read` lets it read one folder, read-only. Nothing here
 * can write; work that edits files goes through `scout ask`.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { normalizeCodexModelValue } from "@openscout/agent-sessions/local";

import type { RuntimeEnv } from "./portable-types.js";
import { resolveClaudeExecutable, resolveExecutableFromSearch } from "./tool-resolution.js";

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
const KILL_GRACE_MS = 3_000;
const OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
const READ_TOOLS = "Read,Grep,Glob";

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

type RunOutput = { code: number | null; stdout: string; stderr: string };

function runBounded(command: string, args: string[], options: {
  stdin: string; cwd: string; env: RuntimeEnv; timeoutMs: number; signal?: AbortSignal;
}): Promise<RunOutput> {
  return new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) return reject(new Error("cancelled"));
    // Its own process group, so a timeout also stops what the launcher started.
    const ownGroup = process.platform !== "win32";
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: ownGroup });
    let stdout = "";
    let stderr = "";
    let failure: Error | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: Error) => {
      if (failure) return;
      failure = reason;
      const signal = (name: NodeJS.Signals) => {
        try {
          if (ownGroup && child.pid) process.kill(-child.pid, name);
          else child.kill(name);
        } catch { /* already gone */ }
      };
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => stop(new Error(`timed out after ${Math.round(options.timeoutMs / 1000)}s`)), options.timeoutMs);
    const onAbort = () => stop(new Error("cancelled"));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const append = (current: string, chunk: Buffer) => {
      if (current.length + chunk.length > OUTPUT_CAP_BYTES) {
        stop(new Error("output exceeded 8 MiB"));
        return current;
      }
      return current + chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.on("error", (error) => { failure ??= error; });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (failure) reject(failure);
      else resolvePromise({ code, stdout, stderr });
    });
    child.stdin.on("error", () => { /* the child may exit before reading */ });
    child.stdin.end(options.stdin);
  });
}

/** An empty folder, so no project CLAUDE.md or AGENTS.md reaches a no-access prompt. */
async function scratchFolder(): Promise<string> {
  const dir = join(tmpdir(), "openscout-one-shot");
  await mkdir(dir, { recursive: true });
  return dir;
}

function tail(text: string): string {
  const line = text.trim().split("\n").filter(Boolean).slice(-3).join(" ");
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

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

type Attempt = { text: string; model: string; usage: OneShotPromptUsage | null };

async function runClaude(input: OneShotPromptInput, model: string, cwd: string, env: RuntimeEnv, timeoutMs: number): Promise<Attempt> {
  const bin = resolveClaudeExecutable(env);
  if (!bin) throw new Error("Claude Code is not installed");
  const access = input.access ?? "none";
  const { code, stdout, stderr } = await runBounded(bin.path, buildClaudeOneShotArgs({ model, access, system: input.system, effort: input.effort }), {
    stdin: input.prompt, cwd, env, timeoutMs, signal: input.signal,
  });
  const parsed = parseClaudeOneShotOutput(stdout);
  if ("error" in parsed) throw new Error(tail(stderr) || parsed.error);
  if (code !== 0) throw new Error(tail(stderr) || `exited with code ${code}`);
  return { text: parsed.text, model, usage: parsed.usage };
}

async function runCodex(input: OneShotPromptInput, model: string, cwd: string, env: RuntimeEnv, timeoutMs: number): Promise<Attempt> {
  const bin = resolveExecutableFromSearch({ env, envKeys: ["OPENSCOUT_CODEX_BIN", "SCOUT_CODEX_BIN", "CODEX_BIN"], names: ["codex"] });
  if (!bin) throw new Error("Codex is not installed");
  const outDir = await mkdtemp(join(tmpdir(), "openscout-one-shot-codex-"));
  const outFile = join(outDir, "last.txt");
  try {
    const stdin = input.system ? `${input.system}\n\n${input.prompt}` : input.prompt;
    const { code, stderr } = await runBounded(bin.path, buildCodexOneShotArgs({ model, cwd, outFile, effort: input.effort }), {
      stdin, cwd, env, timeoutMs, signal: input.signal,
    });
    const text = existsSync(outFile) ? (await readFile(outFile, "utf8")).trim() : "";
    if (code !== 0 || !text) throw new Error(tail(stderr) || `exited with code ${code}`);
    return { text, model, usage: null };
  } finally {
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}

const RUNNERS: Record<OneShotHarness, typeof runClaude> = { claude: runClaude, codex: runCodex };

/** One prompt, one answer. Tries the planned harnesses in order until one answers. */
export async function runOneShotPrompt(input: OneShotPromptInput): Promise<OneShotPromptResult> {
  if (!input.prompt.trim()) throw new OneShotPromptError("prompt is empty", []);
  const access = input.access ?? "none";
  if (!ONE_SHOT_ACCESS.includes(access)) throw new OneShotPromptError(`unknown access: ${access} (none or read)`, []);
  const env = input.env ?? process.env;
  const timeoutMs = input.timeoutMs ?? ONE_SHOT_DEFAULT_TIMEOUT_MS;
  const cwd = access === "read" ? resolve(input.cwd ?? process.cwd()) : await scratchFolder();
  const plan = planOneShotHarnesses(input);
  const fallbacks: OneShotPromptAttempt[] = [];
  const started = Date.now();
  for (const harness of plan) {
    if (input.signal?.aborted) break;
    const model = normalizeOneShotModel(harness, input.model);
    try {
      const result = await RUNNERS[harness](input, model, cwd, env, timeoutMs);
      return { schema: ONE_SHOT_PROMPT_SCHEMA, text: result.text, harness, model: result.model, access,
        durationMs: Date.now() - started, usage: result.usage, fallbacks };
    } catch (error) {
      fallbacks.push({ harness, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const detail = fallbacks.map(attempt => `${attempt.harness}: ${attempt.error}`).join("; ");
  throw new OneShotPromptError(detail || "cancelled", fallbacks);
}

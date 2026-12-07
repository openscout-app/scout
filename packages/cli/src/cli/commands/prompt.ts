import { fstatSync } from "node:fs";

import type { ProviderQuotaRead } from "@openscout/protocol";
import {
  ONE_SHOT_DEFAULT_MODELS,
  ONE_SHOT_HARNESSES,
  OneShotPromptError,
  runOneShotPrompt,
  type OneShotHarness,
  type OneShotPromptInput,
  type OneShotPromptResult,
} from "@openscout/runtime/harnesses";

import type { ScoutCommandContext } from "../context.ts";
import { readProviderUsage } from "./providers.ts";
import { ScoutCliError } from "../errors.ts";

export type PromptCommandOptions = {
  help: boolean;
  prompt: string;
  harness: OneShotHarness | null;
  model: string | null;
  effort: string | null;
  read: boolean;
  cwd: string | null;
  system: string | null;
  timeoutMs: number | null;
};

export type PromptCommandDependencies = {
  run?: (input: OneShotPromptInput) => Promise<OneShotPromptResult>;
  /** Harness order from the quota gauges, most room first; [] when unknown. */
  harnessOrder?: (context: ScoutCommandContext) => Promise<OneShotHarness[]>;
  readStdin?: () => Promise<string>;
};

const VALUE_FLAGS: Record<string, keyof PromptCommandOptions> = {
  "--harness": "harness",
  "--model": "model",
  "-m": "model",
  "--effort": "effort",
  "--cwd": "cwd",
  "-C": "cwd",
  "--system": "system",
  "--timeout": "timeoutMs",
};

const PROMPT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];

export function renderPromptCommandHelp(): string {
  return [
    "Usage: scout -p <prompt> [options]",
    "       scout prompt <prompt> [options]",
    "",
    "Ask Claude Code or Codex one question and print the answer. Nothing is saved:",
    "no Scout record and no harness session. Your own Claude or Codex plan pays.",
    "",
    "Options:",
    "  --harness <claude|codex>  Use this harness only. Default: the one with more quota left,",
    "                            then the other if it fails.",
    `  -m, --model <model>       Model or shorthand (sonnet, opus, astra, 5.5). Implies its harness.`,
    `                            Default: ${ONE_SHOT_DEFAULT_MODELS.claude} (Claude), ${ONE_SHOT_DEFAULT_MODELS.codex} (Codex).`,
    "  --effort <level>          Reasoning effort: low, medium, high, xhigh or max (Codex also ultra).",
    "                            Default: the harness's own.",
    "  --read                    Let the model read the current folder, read-only.",
    "  -C, --cwd <dir>           The folder --read may read (implies --read).",
    "  --system <text>           Replace the system prompt.",
    "  --timeout <30s|5m>        Give up after this long. Default: 3m.",
    "  --json                    Print a scout.prompt/v1 record instead of the text.",
    "",
    "Access: with no flag the model gets no tools and an empty scratch folder. With --read",
    "it may read files in one folder. It can never write; use `scout ask` for work that edits.",
    "",
    "Piped input is added after the prompt:",
    "  git diff | scout -p \"review this\"",
    "  scout -p \"one-line summary of AGENTS.md\" --read",
    "  scout -p \"name three risks\" --harness codex -m astra --json",
  ].join("\n");
}

function parseTimeout(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/u.exec(value.trim());
  if (!match) throw new ScoutCliError(`--timeout needs a duration such as 90s or 5m, not ${value}`);
  const amount = Number(match[1]);
  const ms = match[2] === "ms" ? amount : match[2] === "m" ? amount * 60_000 : amount * 1000;
  if (ms < 1000 || ms > 60 * 60_000) throw new ScoutCliError("--timeout must be between 1s and 60m");
  return ms;
}

export function parsePromptArgs(args: string[]): PromptCommandOptions {
  const options: PromptCommandOptions = { help: false, prompt: "", harness: null, model: null, effort: null, read: false, cwd: null, system: null, timeoutMs: null };
  const words: string[] = [];
  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (literal) { words.push(arg); continue; }
    if (arg === "--") { literal = true; continue; }
    if (arg === "--help" || arg === "-h") { options.help = true; continue; }
    if (arg === "--read") { options.read = true; continue; }
    if (arg === "-p" || arg === "--print") continue;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const key = VALUE_FLAGS[name];
    if (key) {
      const value = eq > 0 ? arg.slice(eq + 1) : args[++index];
      if (value === undefined || value === "") throw new ScoutCliError(`${name} needs a value (try: scout prompt --help)`);
      if (key === "harness") {
        const harness = value.toLowerCase() === "claude-code" ? "claude" : value.toLowerCase();
        if (!ONE_SHOT_HARNESSES.includes(harness as OneShotHarness)) throw new ScoutCliError(`--harness must be claude or codex, not ${value}`);
        options.harness = harness as OneShotHarness;
      } else if (key === "effort") {
        const effort = value.toLowerCase();
        if (!PROMPT_EFFORTS.includes(effort)) throw new ScoutCliError(`--effort must be one of ${PROMPT_EFFORTS.join(", ")}, not ${value}`);
        options.effort = effort;
      } else if (key === "timeoutMs") {
        options.timeoutMs = parseTimeout(value);
      } else if (key === "cwd") {
        options.cwd = value;
        options.read = true;
      } else {
        (options as Record<string, unknown>)[key] = value;
      }
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") throw new ScoutCliError(`unknown option for prompt: ${arg} (try: scout prompt --help)`);
    words.push(arg);
  }
  options.prompt = words.join(" ").trim();
  return options;
}

/**
 * Piped input, when there is any. Reads only a pipe or a file, and gives up
 * if a pipe stays silent, so a held-open stdin (an agent's) cannot hang us.
 */
export async function readPipedStdin(firstByteMs = 1_000): Promise<string> {
  if (process.stdin.isTTY) return "";
  try {
    const stat = fstatSync(0);
    if (!stat.isFIFO() && !stat.isFile()) return "";
  } catch {
    return "";
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let started = false;
    const finish = () => {
      clearTimeout(idle);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk: Buffer) => { started = true; chunks.push(chunk); };
    const idle = setTimeout(() => { if (!started) finish(); }, firstByteMs);
    process.stdin.on("data", onData);
    process.stdin.once("end", finish);
  });
}

/** Claude and Codex ordered by their fullest quota window, emptiest first. */
export function harnessOrderFromQuotas(read: ProviderQuotaRead): OneShotHarness[] {
  const fill = new Map<OneShotHarness, number>();
  for (const window of read.windows ?? []) {
    const provider = String(window.provider ?? "").toLowerCase();
    const harness: OneShotHarness | null = provider === "claude" || provider === "anthropic" ? "claude"
      : provider === "codex" || provider === "openai" ? "codex" : null;
    if (!harness) continue;
    const used = window.usedPercent ?? (window.percentRemaining !== undefined ? 100 - window.percentRemaining : undefined);
    if (used === undefined || !Number.isFinite(used)) continue;
    fill.set(harness, Math.max(fill.get(harness) ?? 0, used));
  }
  return [...ONE_SHOT_HARNESSES].sort((a, b) => (fill.get(a) ?? 50) - (fill.get(b) ?? 50));
}

export async function readHarnessOrder(context: ScoutCommandContext): Promise<OneShotHarness[]> {
  // The same quota the Scout app shows; the runtime's read when the app is not answering.
  const read = readProviderUsage(context).then(report => harnessOrderFromQuotas({
    schema: "scout.provider-quotas/v1", generatedAt: report.generatedAt, availability: report.availability === "unknown" ? "unknown" : "available",
    refresh: report.refresh, coverage: report.coverage,
    windows: report.providers.flatMap(pool => pool.windows.filter(window => !window.freshness.stale).map(window => window.facts)),
  }));
  // Startup does not wait on a slow read: Claude first, then Codex.
  const late = new Promise<OneShotHarness[]>(resolve => setTimeout(() => resolve([]), 2_000).unref?.());
  return Promise.race([read, late]).catch(() => []);
}

export async function runPromptCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: PromptCommandDependencies = {},
): Promise<void> {
  const options = parsePromptArgs(args);
  if (options.help) {
    context.output.writeText(renderPromptCommandHelp());
    return;
  }
  const piped = await (dependencies.readStdin ?? readPipedStdin)();
  const prompt = [options.prompt, piped.trim()].filter(Boolean).join("\n\n");
  if (!prompt) throw new ScoutCliError("scout -p needs a prompt: scout -p \"your question\" (or pipe text in)");

  const pinned = Boolean(options.harness || options.model);
  const order = pinned ? [] : await (dependencies.harnessOrder ?? readHarnessOrder)(context);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  let result: OneShotPromptResult;
  try {
    result = await (dependencies.run ?? runOneShotPrompt)({
      prompt,
      system: options.system,
      harness: options.harness,
      model: options.model,
      effort: options.effort,
      access: options.read ? "read" : "none",
      cwd: options.cwd ?? context.cwd,
      order,
      timeoutMs: options.timeoutMs ?? undefined,
      signal: controller.signal,
      env: context.env,
    });
  } catch (error) {
    if (error instanceof OneShotPromptError) throw new ScoutCliError(`prompt failed: ${error.message}`);
    throw error;
  } finally {
    process.off("SIGINT", cancel);
  }
  for (const attempt of result.fallbacks) {
    context.stderr(`${attempt.harness} failed (${attempt.error}); answered by ${result.harness}`);
  }
  context.output.writeValue(result, value => value.text);
}

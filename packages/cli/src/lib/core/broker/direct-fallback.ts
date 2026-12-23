/**
 * Optional direct execution for callers that explicitly permit an unbrokered
 * local run. By default a failed ask stays failed and has no alternate runner.
 */
import {
  normalizeScoutRuntimeModel,
  parseScoutComposerRouteTarget,
  type ExecutionMode,
  type SandboxRequest,
  type ScoutFallbackRunRecord,
  type ScoutFallbackRunReport,
  type SessionPlacement,
} from "@openscout/protocol";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { nativeSessionUuid, type ScoutAskWorkspace } from "./ask-types.ts";
import {
  formatBrokerErrorShortReason,
  formatTargetHarnessError,
  isCallerInputError,
  isSecurityOrPolicyError,
  isTargetHarnessError,
  type ScoutErrorOrigin,
} from "./broker-capability.ts";
import { createFallbackReceipt, redactFallbackRun } from "./fallback-receipt.ts";

export type DirectFallbackHarness = "claude" | "codex" | "grok" | "kimi" | "athena";

export interface DirectHarnessCommandSpec {
  readonly harness: DirectFallbackHarness;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdinText: string;
}

export interface DirectHarnessRunOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type DirectHarnessRunner = (
  spec: DirectHarnessCommandSpec,
) => Promise<DirectHarnessRunOutput>;

export interface DirectHarnessFallbackEligibilityInput {
  readonly error: unknown;
  readonly host?: string;
  readonly to?: string;
  readonly task?: {
    readonly fyi?: boolean;
    readonly cancel?: boolean;
    readonly operator?: boolean;
    readonly ref?: string;
    readonly continue?: string;
  };
  readonly channel?: string;
  readonly completion?: unknown;
  readonly relation?: unknown;
  readonly noDirectFallback?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly harness?: string;
  readonly model?: string;
  readonly runtimeProfile?: string;
  readonly projectPath?: string;
  readonly currentDirectory?: string;
  readonly placement?: SessionPlacement;
  readonly executionMode?: ExecutionMode;
  readonly workload?: string;
  readonly sandbox?: SandboxRequest;
  readonly workspace?: ScoutAskWorkspace;
  readonly outcomeUncertain?: boolean;
  /** Caller supplied an explicit idempotency key (`--request-id` / `requestId`). */
  readonly explicitRequestId?: boolean;
}

export interface DirectHarnessFallbackPlan {
  readonly harness: DirectFallbackHarness;
  /** The model name the harness receives, resolved the way the runtime resolves it. */
  readonly model?: string;
  /** The model as the caller or the launch profile named it. */
  readonly requestedModel?: string;
  readonly projectPath: string;
  readonly fallbackReason: string;
}

export interface DirectHarnessFallbackResult {
  readonly ok: boolean;
  readonly mode: "direct_fallback";
  readonly fallbackReason: string;
  readonly harness: DirectFallbackHarness;
  readonly model?: string;
  readonly projectPath: string;
  readonly reply: string;
  readonly stdout: string;
  readonly stderr: string;
  /** Null when the harness never started or timed out. */
  readonly exitCode: number | null;
  readonly nativeSessionId?: string;
  readonly receiptPath?: string;
  /** Set when the runtime was back in time to record this run as an ask. */
  readonly recorded?: ScoutFallbackRunRecord;
  readonly errorOrigin?: ScoutErrorOrigin;
  readonly retryable?: boolean;
  readonly error?: string;
}

const DEFAULT_FALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const KIMI_INLINE_PROMPT_MAX_BYTES = 128 * 1024;

export function isDirectFallbackDisabled(
  noDirectFallback?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.OPENSCOUT_ALLOW_DIRECT_FALLBACK !== "1" || explicitlyDisabled(noDirectFallback, env);
}

function explicitlyDisabled(noDirectFallback?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (noDirectFallback === true) return true;
  const raw = env.OPENSCOUT_NO_DIRECT_FALLBACK?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function normalizeDirectHarnessToken(value: string | undefined): DirectFallbackHarness | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "claude" || normalized === "claude-code" || normalized === "claude_code") {
    return "claude";
  }
  if (normalized === "codex" || normalized === "codex-app-server" || normalized === "codex_app_server") {
    return "codex";
  }
  if (normalized === "grok" || normalized === "grok-acp" || normalized === "grok_acp") {
    return "grok";
  }
  if (normalized === "kimi" || normalized === "kimi-acp" || normalized === "kimi_acp" || normalized === "kimi-code") {
    return "kimi";
  }
  if (normalized === "athena") {
    return "athena";
  }
  return null;
}

/**
 * Resolve a directly runnable local harness (and any profile-default model)
 * from explicit harness, launch profile (`fable`, `opus`, `grok`, `kimi`,
 * `codex`, `athena`), model name, or `OPENSCOUT_DIRECT_FALLBACK_HARNESS`.
 * Returns `null` when no directly runnable local harness can be inferred safely.
 */
export function resolveDirectFallbackTarget(input: {
  readonly harness?: string;
  readonly model?: string;
  readonly runtimeProfile?: string;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly harness: DirectFallbackHarness; readonly model?: string } | null {
  const explicitModel = input.model?.trim() || undefined;
  const explicitHarness = normalizeDirectHarnessToken(input.harness);
  if (explicitHarness) {
    return { harness: explicitHarness, ...(explicitModel ? { model: explicitModel } : {}) };
  }

  const profile = input.runtimeProfile?.trim().toLowerCase();
  if (profile === "fable") {
    return { harness: "claude", model: explicitModel ?? "fable" };
  }
  if (profile === "opus") {
    return { harness: "claude", model: explicitModel ?? "opus" };
  }
  if (profile === "claude") {
    return { harness: "claude", ...(explicitModel ? { model: explicitModel } : {}) };
  }
  if (profile === "grok") {
    return { harness: "grok", ...(explicitModel ? { model: explicitModel } : {}) };
  }
  if (profile === "kimi") {
    return { harness: "kimi", ...(explicitModel ? { model: explicitModel } : {}) };
  }
  if (profile === "codex") {
    return { harness: "codex", ...(explicitModel ? { model: explicitModel } : {}) };
  }
  if (profile === "athena") {
    return { harness: "athena", ...(explicitModel ? { model: explicitModel } : {}) };
  }

  const modelLower = explicitModel?.toLowerCase();
  if (modelLower) {
    if (modelLower.startsWith("athena")) return { harness: "athena", model: explicitModel };
    if (modelLower.startsWith("grok")) return { harness: "grok", model: explicitModel };
    if (modelLower.startsWith("kimi") || modelLower.startsWith("moonshot")) return { harness: "kimi", model: explicitModel };
    if (modelLower.startsWith("claude") || modelLower === "opus" || modelLower === "sonnet" || modelLower === "haiku" || modelLower === "fable") {
      return { harness: "claude", model: explicitModel };
    }
    if (modelLower === "astra" || modelLower.startsWith("gpt-") || modelLower.startsWith("o1") || modelLower.startsWith("o3") || modelLower.startsWith("o4") || modelLower.includes("codex")) {
      return { harness: "codex", model: explicitModel };
    }
  }

  const envDefault = normalizeDirectHarnessToken(input.env?.OPENSCOUT_DIRECT_FALLBACK_HARNESS);
  if (envDefault) {
    return { harness: envDefault, ...(explicitModel ? { model: explicitModel } : {}) };
  }

  return null;
}

export function resolveDirectFallbackHarness(input: {
  readonly harness?: string;
  readonly model?: string;
  readonly runtimeProfile?: string;
  readonly env?: NodeJS.ProcessEnv;
}): DirectFallbackHarness | null {
  return resolveDirectFallbackTarget(input)?.harness ?? null;
}

// Retrying the same runtime request does not authorize launching a new harness.
export function canRetryLocalAsk(input: DirectHarnessFallbackEligibilityInput): boolean {
  // An explicit opt-out keeps the existing single-attempt behavior.
  return !explicitlyDisabled(input.noDirectFallback, input.env) && resolveLocalAskTarget(input) !== null;
}

function resolveLocalAskTarget(input: DirectHarnessFallbackEligibilityInput) {
  const env = input.env ?? process.env;
  if (!input.error) {
    return null;
  }
  if (
    isSecurityOrPolicyError(input.error)
    || isCallerInputError(input.error)
    || isTargetHarnessError(input.error)
  ) {
    return null;
  }
  // The direct runner starts a fresh session and cannot honor an exact address.
  if (input.host?.trim() || nativeSessionUuid(input.to)
    || (input.to && parseScoutComposerRouteTarget(input.to)?.kind === "session_id")) {
    return null;
  }
  if (
    input.task?.fyi
    || input.task?.cancel
    || input.task?.operator
    || input.task?.ref
    || input.task?.continue
    || input.channel
    || input.completion
    || input.relation
  ) {
    return null;
  }

  const target = resolveDirectFallbackTarget({
    harness: input.harness,
    model: input.model,
    runtimeProfile: input.runtimeProfile,
    env,
  });
  if (!target) {
    return null;
  }

  const rawDir = input.projectPath?.trim() || input.currentDirectory?.trim();
  if (!rawDir) {
    return null;
  }
  return { target, rawDir };
}

function requestsSandboxIsolation(sandbox: SandboxRequest | undefined): boolean {
  if (!sandbox) return false;
  const profile = sandbox.profile?.trim().toLowerCase();
  if (profile === "none" && sandbox.require === undefined) return false;
  return true;
}

function hasUnenforceableDirectFallbackConstraints(
  input: DirectHarnessFallbackEligibilityInput,
): boolean {
  if (input.executionMode === "workload") return true;
  if (Boolean(input.workload?.trim())) return true;
  if (requestsSandboxIsolation(input.sandbox)) return true;
  if (input.placement !== undefined && input.placement !== "background") return true;
  if (input.workspace === "new_worktree") return true;
  return false;
}

function isUncertainReceiptError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message, body, cause } = error as {
    code?: unknown;
    message?: unknown;
    body?: unknown;
    cause?: unknown;
  };
  if (typeof code === "string" && /request_outcome_unknown/i.test(code)) return true;
  if (typeof message === "string" && /request_outcome_unknown/i.test(message)) return true;
  if (typeof body === "string" && /request_outcome_unknown/i.test(body)) return true;
  return cause !== error && isUncertainReceiptError(cause);
}

/**
 * Broad "always solve the user's problem" eligibility gate with strict
 * fail-closed security & input guards:
 *
 * - BLOCKS on security/auth/policy/permission/trust/path-safety errors (401/403,
 *   `permission_denied`, `trust_required`, `symlink`, `sandbox_violation`, etc.)
 * - BLOCKS on caller-input errors (400/404/409/422, bad flags, invalid `promptFile`)
 * - BLOCKS on target-harness errors (`errorOrigin === "target_harness"`)
 * - BLOCKS on uncertain receipt outcomes (`outcomeUncertain` or `request_outcome_unknown`)
 *   so an already-accepted runtime ask is never duplicated by a fresh direct launch
 * - BLOCKS when execution constraints cannot be honored by a fresh local CLI
 *   (`sandbox`, `workload`, `executionMode: "workload"`, non-background `placement`,
 *   or `workspace: "new_worktree"`)
 * - BLOCKS on `--no-direct-fallback` / `OPENSCOUT_NO_DIRECT_FALLBACK=1`,
 *   remote `--on <host>`, exact sessions, FYI, cancel, operator, channel, ref, continue, or
 *   explicit completion asks
 * - REQUIRES OPENSCOUT_ALLOW_DIRECT_FALLBACK=1 for any other Scout/broker failure
 *   (ECONNREFUSED, timeout, 500/502/503/504, malformed `/v1/node`,
 *   `BrokerVersionSkewError`, unexpected broker/runtime error).
 */
export function resolveDirectHarnessFallbackPlan(
  input: DirectHarnessFallbackEligibilityInput,
): DirectHarnessFallbackPlan | null {
  if (isDirectFallbackDisabled(input.noDirectFallback, input.env)) return null;
  if (input.outcomeUncertain === true || input.explicitRequestId === true || isUncertainReceiptError(input.error)) return null;
  if (hasUnenforceableDirectFallbackConstraints(input)) return null;
  const local = resolveLocalAskTarget(input);
  if (!local) return null;
  const { target, rawDir } = local;
  const projectPath = resolve(rawDir);
  const model = target.model ? normalizeScoutRuntimeModel(target.harness, target.model) : null;
  return {
    harness: target.harness,
    ...(model ? { requestedModel: model.requested, model: model.ok ? model.resolved : model.requested } : {}),
    projectPath,
    fallbackReason: formatBrokerErrorShortReason(input.error),
  };
}

/**
 * Build a safe, non-interactive local CLI invocation that preserves normal
 * harness safety/permission defaults (NEVER injects bypass/yolo/auto-approve
 * flags) and feeds long briefs via stdin or a temporary prompt file.
 */
export function buildDirectHarnessCommand(input: {
  readonly harness: DirectFallbackHarness;
  readonly prompt: string;
  readonly model?: string;
  readonly projectPath: string;
  readonly promptFilePath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): DirectHarnessCommandSpec {
  const env = input.env ?? process.env;
  const model = input.model?.trim() || undefined;

  if (input.harness === "claude") {
    const command = env.OPENSCOUT_DIRECT_FALLBACK_CLAUDE_BIN?.trim() || "claude";
    const args = ["-p", "--output-format", "text"];
    if (model) {
      args.push("--model", model);
    }
    return {
      harness: "claude",
      command,
      args,
      cwd: input.projectPath,
      stdinText: input.prompt,
    };
  }

  if (input.harness === "codex") {
    const command = env.OPENSCOUT_DIRECT_FALLBACK_CODEX_BIN?.trim() || "codex";
    const args = ["exec"];
    if (model) {
      args.push("--model", model);
    }
    // `-` tells `codex exec` to read the prompt from stdin.
    args.push("-");
    return {
      harness: "codex",
      command,
      args,
      cwd: input.projectPath,
      stdinText: input.prompt,
    };
  }

  if (input.harness === "grok") {
    const command = env.OPENSCOUT_DIRECT_FALLBACK_GROK_BIN?.trim() || "grok";
    const args = input.promptFilePath
      ? ["--prompt-file", input.promptFilePath, "--output-format", "plain", "--cwd", input.projectPath]
      : ["-p", "--output-format", "plain", "--cwd", input.projectPath];
    if (model) {
      args.push("--model", model);
    }
    return {
      harness: "grok",
      command,
      args,
      cwd: input.projectPath,
      stdinText: input.promptFilePath ? "" : input.prompt,
    };
  }

  if (input.harness === "kimi") {
    const command = env.OPENSCOUT_DIRECT_FALLBACK_KIMI_BIN?.trim() || "kimi";
    const promptArg = input.promptFilePath && Buffer.byteLength(input.prompt, "utf8") > KIMI_INLINE_PROMPT_MAX_BYTES
      ? `Read and follow the complete instructions in ${input.promptFilePath}.`
      : input.prompt;
    const args = ["-p", promptArg, "--output-format", "text"];
    if (model) {
      args.push("--model", model);
    }
    return {
      harness: "kimi",
      command,
      args,
      cwd: input.projectPath,
      stdinText: input.prompt,
    };
  }

  // `athena` synthetic harness binary (supports override or local mock CLI)
  const command = env.OPENSCOUT_DIRECT_FALLBACK_ATHENA_BIN?.trim() || "athena";
  const args = model ? ["--model", model] : [];
  return {
    harness: "athena",
    command,
    args,
    cwd: input.projectPath,
    stdinText: input.prompt,
  };
}

export async function runDirectHarnessCommand(
  spec: DirectHarnessCommandSpec,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<DirectHarnessRunOutput> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FALLBACK_TIMEOUT_MS;
  return new Promise<DirectHarnessRunOutput>((resolvePromise, rejectPromise) => {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      rejectPromise(Object.assign(
        new Error(`Direct ${spec.harness} fallback timed out after ${Math.round(timeoutMs / 1000)}s`),
        { stdout: Buffer.concat(stdoutChunks).toString("utf8"), stderr: Buffer.concat(stderrChunks).toString("utf8") },
      ));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
      });
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before consuming full stdin.
    });
    child.stdin.end(spec.stdinText, "utf8");
  });
}

/** `codex exec` prints its session id in the banner, before it echoes the prompt. */
function nativeSessionIdFrom(harness: DirectFallbackHarness, stderr: string): string | undefined {
  return harness === "codex" ? /^session id: ([0-9a-f-]{36})\s*$/im.exec(stderr)?.[1] : undefined;
}

const ERROR_DETAIL_MAX_CHARS = 4_000;

/** The harness's own error, without the banner and echoed prompt around it. */
function harnessErrorDetail(harness: DirectFallbackHarness, stderr: string, exitCode: number): string {
  const clean = stderr.trim();
  if (!clean) return `exited with code ${exitCode}`;
  const codexError = harness === "codex" ? [...clean.matchAll(/^ERROR: (.+)$/gm)].at(-1)?.[1]?.trim() : undefined;
  if (codexError) {
    try {
      const message = (JSON.parse(codexError) as { error?: { message?: unknown } }).error?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {
      // Plain text.
    }
    return codexError;
  }
  return clean.length > ERROR_DETAIL_MAX_CHARS ? `…${clean.slice(-ERROR_DETAIL_MAX_CHARS)}` : clean;
}

/** Sends a finished run to the runtime. Rejects while the runtime is still away. */
export type FallbackRunReporter = (run: ScoutFallbackRunReport) => Promise<ScoutFallbackRunRecord>;

export async function executeDirectHarnessFallback(input: {
  readonly plan: DirectHarnessFallbackPlan;
  readonly prompt: string;
  readonly requestId?: string;
  readonly requesterId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly logStderr?: (line: string) => void;
  readonly runner?: DirectHarnessRunner;
  readonly report?: FallbackRunReporter;
}): Promise<DirectHarnessFallbackResult> {
  const env = input.env ?? process.env;
  const { plan } = input;
  const warning = `[scout] broker unavailable (${plan.fallbackReason}); fell back to direct local ${plan.harness} execution`;
  if (input.logStderr) {
    input.logStderr(warning);
  } else {
    process.stderr.write(`${warning}\n`);
  }

  const startedAt = Date.now();
  const started = {
    requestId: input.requestId?.trim() || randomUUID(),
    ...(input.requesterId?.trim() ? { requesterId: input.requesterId.trim() } : {}),
    body: input.prompt,
    projectPath: plan.projectPath,
    harness: plan.harness,
    ...(plan.requestedModel ? { requestedModel: plan.requestedModel } : {}),
    ...(plan.model ? { model: plan.model } : {}),
    startedAt,
    fallbackReason: plan.fallbackReason,
  };
  // Written before the run, so a caller killed midway still leaves the request behind.
  const receipt = createFallbackReceipt(env);
  await receipt.write({ running: true, run: redactFallbackRun({ ...started, completedAt: startedAt, ok: false }) });

  let tempPromptDirectory: string | undefined;
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let failure: string | undefined;
  try {
    let promptFilePath: string | undefined;
    if (plan.harness === "grok"
      || (plan.harness === "kimi" && Buffer.byteLength(input.prompt, "utf8") > KIMI_INLINE_PROMPT_MAX_BYTES)) {
      // mkdtemp makes the directory readable by its owner only.
      tempPromptDirectory = await mkdtemp(join(tmpdir(), "openscout-direct-fallback-"));
      promptFilePath = join(tempPromptDirectory, "prompt.md");
      await writeFile(promptFilePath, input.prompt, { encoding: "utf8", mode: 0o600 });
    }
    const spec = buildDirectHarnessCommand({
      harness: plan.harness,
      prompt: input.prompt,
      model: plan.model,
      projectPath: plan.projectPath,
      promptFilePath,
      env,
    });
    const runner = input.runner ?? ((cmd) => runDirectHarnessCommand(cmd, { env }));
    ({ stdout, stderr, exitCode } = await runner(spec));
    if (exitCode !== 0) failure = harnessErrorDetail(plan.harness, stderr, exitCode);
  } catch (error) {
    // The harness never started or timed out. That is a failed run, not a lost one.
    const partial = error as { stdout?: unknown; stderr?: unknown };
    failure = error instanceof Error ? error.message : String(error);
    stdout = typeof partial?.stdout === "string" ? partial.stdout : "";
    stderr = typeof partial?.stderr === "string" && partial.stderr.trim() ? partial.stderr : failure;
  } finally {
    if (tempPromptDirectory) {
      await rm(tempPromptDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }

  const reply = stdout.trim();
  const ok = failure === undefined;
  const nativeSessionId = nativeSessionIdFrom(plan.harness, stderr);
  const run = redactFallbackRun({
    ...started,
    ...(nativeSessionId ? { nativeSessionId } : {}),
    completedAt: Date.now(),
    ok,
    ...(exitCode !== null ? { exitCode } : {}),
    ...(reply ? { output: reply } : {}),
    ...(failure !== undefined ? { error: failure } : {}),
  });
  await receipt.write({ run });
  // If the runtime is still away, it imports the receipt when it is back.
  const recorded = await input.report?.(run).catch(() => undefined);
  if (recorded) await receipt.write({ run, imported: { at: Date.now(), invocationId: recorded.invocationId } });

  return {
    ok,
    mode: "direct_fallback",
    fallbackReason: plan.fallbackReason,
    harness: plan.harness,
    ...(plan.model ? { model: plan.model } : {}),
    projectPath: plan.projectPath,
    reply,
    stdout,
    stderr,
    exitCode,
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(receipt.path ? { receiptPath: receipt.path } : {}),
    ...(recorded ? { recorded } : {}),
    ...(failure !== undefined
      ? {
          errorOrigin: "target_harness" as const,
          retryable: false,
          error: formatTargetHarnessError(failure, plan.harness),
        }
      : {}),
  };
}

/**
 * Direct local harness fallback ("Never a Scout Failure").
 *
 * When a local ask targets a directly runnable local harness (e.g. `claude`,
 * `codex`, `athena`) in a local project directory and the local Scout broker is
 * transiently unavailable (ECONNREFUSED, timeout, HTTP 502/503/504, transient
 * `/v1/node`), Scout falls back transparently to running the exact local
 * harness CLI safely (preserving normal permission defaults, piping long briefs
 * via stdin to avoid argv limits) and returns an honest structured receipt with
 * `mode: "direct_fallback"` and `fallbackReason`.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
  formatBrokerErrorShortReason,
  formatTargetHarnessError,
  isBrokerTransientFailure,
  type ScoutErrorOrigin,
} from "./broker-capability.ts";

export type DirectFallbackHarness = "claude" | "codex" | "athena";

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
}

export interface DirectHarnessFallbackPlan {
  readonly harness: DirectFallbackHarness;
  readonly model?: string;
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
  readonly exitCode: number;
  readonly receiptPath?: string;
  readonly errorOrigin?: ScoutErrorOrigin;
  readonly retryable?: boolean;
  readonly error?: string;
}

const DEFAULT_FALLBACK_TIMEOUT_MS = 10 * 60 * 1000;

export function isDirectFallbackDisabled(
  noDirectFallback?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (noDirectFallback === true) return true;
  const raw = env.OPENSCOUT_NO_DIRECT_FALLBACK?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Resolve a directly runnable local harness from explicit harness, runtime
 * profile, model name, or `OPENSCOUT_DIRECT_FALLBACK_HARNESS`.
 * Returns `null` when no directly runnable local harness can be inferred safely.
 */
export function resolveDirectFallbackHarness(input: {
  readonly harness?: string;
  readonly model?: string;
  readonly runtimeProfile?: string;
  readonly env?: NodeJS.ProcessEnv;
}): DirectFallbackHarness | null {
  const normalizedHarness = input.harness?.trim().toLowerCase();
  if (normalizedHarness === "claude" || normalizedHarness === "claude-code" || normalizedHarness === "claude_code") {
    return "claude";
  }
  if (normalizedHarness === "codex" || normalizedHarness === "codex-app-server" || normalizedHarness === "codex_app_server") {
    return "codex";
  }
  if (normalizedHarness === "athena") {
    return "athena";
  }

  const profile = input.runtimeProfile?.trim().toLowerCase();
  if (profile === "opus" || profile === "claude") {
    return "claude";
  }
  if (profile === "codex") {
    return "codex";
  }
  if (profile === "athena") {
    return "athena";
  }

  const model = input.model?.trim().toLowerCase();
  if (model) {
    if (model.startsWith("athena")) return "athena";
    if (model.startsWith("claude") || model === "opus" || model === "sonnet" || model === "haiku") {
      return "claude";
    }
    if (model.startsWith("gpt-") || model.startsWith("o1") || model.startsWith("o3") || model.startsWith("o4") || model.includes("codex")) {
      return "codex";
    }
  }

  const envDefault = input.env?.OPENSCOUT_DIRECT_FALLBACK_HARNESS?.trim().toLowerCase();
  if (envDefault === "claude" || envDefault === "codex" || envDefault === "athena") {
    return envDefault;
  }

  return null;
}

/**
 * Narrow, safe eligibility gate: ONLY triggers on transient broker failures for
 * local, non-FYI, non-cancel, non-remote, non-explicit-completion asks where a
 * concrete local `projectPath` and runnable local harness are known.
 */
export function resolveDirectHarnessFallbackPlan(
  input: DirectHarnessFallbackEligibilityInput,
): DirectHarnessFallbackPlan | null {
  const env = input.env ?? process.env;
  if (isDirectFallbackDisabled(input.noDirectFallback, env)) {
    return null;
  }
  if (!isBrokerTransientFailure(input.error)) {
    return null;
  }
  if (input.host?.trim()) {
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

  const harness = resolveDirectFallbackHarness({
    harness: input.harness,
    model: input.model,
    runtimeProfile: input.runtimeProfile,
    env,
  });
  if (!harness) {
    return null;
  }

  const rawDir = input.projectPath?.trim() || input.currentDirectory?.trim();
  if (!rawDir) {
    return null;
  }
  const projectPath = resolve(rawDir);
  return {
    harness,
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    projectPath,
    fallbackReason: formatBrokerErrorShortReason(input.error),
  };
}

/**
 * Build a safe, non-interactive local CLI invocation that preserves normal
 * harness safety/permission defaults (NEVER injects bypass/yolo flags) and
 * streams the prompt over stdin so 200-line briefs never hit argv limits.
 */
export function buildDirectHarnessCommand(input: {
  readonly harness: DirectFallbackHarness;
  readonly prompt: string;
  readonly model?: string;
  readonly projectPath: string;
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
      rejectPromise(new Error(`Direct ${spec.harness} fallback timed out after ${Math.round(timeoutMs / 1000)}s`));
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

async function persistDirectFallbackReceiptBestEffort(
  record: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const baseHome = env.OPENSCOUT_CONTROL_HOME?.trim()
      || join(env.HOME?.trim() || homedir(), ".openscout");
    const dir = join(baseHome, "state", "fallback-receipts");
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, `fallback-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
    await writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    return filePath;
  } catch {
    return undefined;
  }
}

export async function executeDirectHarnessFallback(input: {
  readonly plan: DirectHarnessFallbackPlan;
  readonly prompt: string;
  readonly requestId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly logStderr?: (line: string) => void;
  readonly runner?: DirectHarnessRunner;
}): Promise<DirectHarnessFallbackResult> {
  const env = input.env ?? process.env;
  const warning = `[scout] broker unavailable (${input.plan.fallbackReason}); fell back to direct local ${input.plan.harness} execution`;
  if (input.logStderr) {
    input.logStderr(warning);
  } else {
    process.stderr.write(`${warning}\n`);
  }

  const spec = buildDirectHarnessCommand({
    harness: input.plan.harness,
    prompt: input.prompt,
    model: input.plan.model,
    projectPath: input.plan.projectPath,
    env,
  });

  const runner = input.runner ?? ((cmd) => runDirectHarnessCommand(cmd, { env }));
  const output = await runner(spec);
  const reply = output.stdout.trim();
  const ok = output.exitCode === 0;

  const receiptPath = await persistDirectFallbackReceiptBestEffort(
    {
      schemaVersion: 1,
      mode: "direct_fallback",
      createdAt: Date.now(),
      requestId: input.requestId ?? null,
      fallbackReason: input.plan.fallbackReason,
      harness: input.plan.harness,
      model: input.plan.model ?? null,
      projectPath: input.plan.projectPath,
      command: spec.command,
      args: spec.args,
      exitCode: output.exitCode,
      ok,
      replyBytes: Buffer.byteLength(reply, "utf8"),
      stderrPreview: output.stderr.trim().slice(0, 500),
    },
    env,
  );

  const errorDetail = !ok
    ? formatTargetHarnessError(
        output.stderr.trim() || `exited with code ${output.exitCode}`,
        input.plan.harness,
      )
    : undefined;

  return {
    ok,
    mode: "direct_fallback",
    fallbackReason: input.plan.fallbackReason,
    harness: input.plan.harness,
    ...(input.plan.model ? { model: input.plan.model } : {}),
    projectPath: input.plan.projectPath,
    reply,
    stdout: output.stdout,
    stderr: output.stderr,
    exitCode: output.exitCode,
    ...(receiptPath ? { receiptPath } : {}),
    ...(!ok
      ? {
          errorOrigin: "target_harness" as const,
          retryable: false,
          error: errorDetail,
        }
      : {}),
  };
}

/**
 * Deterministic seeded session-shape & size profiles for the Athena synthetic
 * harness (`harness: "athena"`).
 *
 * Covers all five Nanocode payload profiles (`chat`, `tools`, `agent`,
 * `thinking`, `large-body`) plus an anonymized `opus-workday` multi-agent
 * coding session profile (multi-round tool bursts, ~15% >64 KiB diffs,
 * ~8% permission gates, occasional subagent fan-out).
 */
import { SeededPrng } from "../../spine/bench/prng.js";

export const ATHENA_SIM_PROFILE_NAMES = [
  "chat",
  "tools",
  "agent",
  "thinking",
  "large-body",
  "opus-workday",
] as const;

export type AthenaSimProfileName = (typeof ATHENA_SIM_PROFILE_NAMES)[number];

export type AthenaToolName = "read_file" | "edit_file" | "bash" | "grep" | "search";

export interface AthenaSimProfileSpec {
  readonly name: AthenaSimProfileName;
  readonly description: string;
  readonly minPayloadBytes: number;
  readonly maxPayloadBytes: number;
  readonly thinkingMinBytes: number;
  readonly thinkingMaxBytes: number;
  readonly toolCallsMin: number;
  readonly toolCallsMax: number;
  readonly largeOutputProbability: number;
  readonly permissionProbability: number;
  readonly subagentFanoutProbability: number;
}

export const ATHENA_SIM_PROFILES: Readonly<Record<AthenaSimProfileName, AthenaSimProfileSpec>> = {
  chat: {
    name: "chat",
    description: "Short conversational Q&A turns (64 B - 2 KiB)",
    minPayloadBytes: 64,
    maxPayloadBytes: 2 * 1024,
    thinkingMinBytes: 64,
    thinkingMaxBytes: 512,
    toolCallsMin: 0,
    toolCallsMax: 1,
    largeOutputProbability: 0,
    permissionProbability: 0,
    subagentFanoutProbability: 0,
  },
  tools: {
    name: "tools",
    description: "Rapid-fire tool bursts with realistic structured payloads (1 - 64 KiB)",
    minPayloadBytes: 1024,
    maxPayloadBytes: 64 * 1024,
    thinkingMinBytes: 256,
    thinkingMaxBytes: 2 * 1024,
    toolCallsMin: 4,
    toolCallsMax: 10,
    largeOutputProbability: 0.05,
    permissionProbability: 0.12,
    subagentFanoutProbability: 0,
  },
  agent: {
    name: "agent",
    description: "Iterative coding loop: search, read, edit, verify (200 B - 16 KiB)",
    minPayloadBytes: 200,
    maxPayloadBytes: 16 * 1024,
    thinkingMinBytes: 200,
    thinkingMaxBytes: 4 * 1024,
    toolCallsMin: 3,
    toolCallsMax: 6,
    largeOutputProbability: 0.02,
    permissionProbability: 0.1,
    subagentFanoutProbability: 0.08,
  },
  thinking: {
    name: "thinking",
    description: "Deep streamed reasoning and multi-tool planning traces (64 - 512 KiB)",
    minPayloadBytes: 2 * 1024,
    maxPayloadBytes: 32 * 1024,
    thinkingMinBytes: 64 * 1024,
    thinkingMaxBytes: 192 * 1024,
    toolCallsMin: 2,
    toolCallsMax: 5,
    largeOutputProbability: 0.1,
    permissionProbability: 0.08,
    subagentFanoutProbability: 0.05,
  },
  "large-body": {
    name: "large-body",
    description: "Oversized diffs and build logs crossing Spine's 64 KiB blob offload threshold (70 - 512 KiB)",
    minPayloadBytes: 70 * 1024,
    maxPayloadBytes: 180 * 1024,
    thinkingMinBytes: 512,
    thinkingMaxBytes: 4 * 1024,
    toolCallsMin: 1,
    toolCallsMax: 3,
    largeOutputProbability: 1.0,
    permissionProbability: 0.05,
    subagentFanoutProbability: 0,
  },
  "opus-workday": {
    name: "opus-workday",
    description: "Anonymized multi-agent engineering workday (3-8 tool bursts, 15% >64 KiB diffs, 8% permission gates)",
    minPayloadBytes: 384,
    maxPayloadBytes: 24 * 1024,
    thinkingMinBytes: 512,
    thinkingMaxBytes: 8 * 1024,
    toolCallsMin: 3,
    toolCallsMax: 8,
    largeOutputProbability: 0.15,
    permissionProbability: 0.08,
    subagentFanoutProbability: 0.1,
  },
};

export interface AthenaToolCallPlan {
  readonly callId: string;
  readonly toolName: AthenaToolName;
  readonly input: Readonly<Record<string, unknown>>;
  readonly requiresPermission: boolean;
  readonly permissionTitle?: string;
  readonly permissionScopeHint?: string;
  readonly outputText: string;
  readonly outputBytes: number;
}

export interface AthenaTurnPlan {
  readonly profile: AthenaSimProfileName;
  readonly seed: number;
  readonly turnIndex: number;
  readonly thinkingChunks: readonly string[];
  readonly thinkingBytes: number;
  readonly toolCalls: readonly AthenaToolCallPlan[];
  readonly assistantChunks: readonly string[];
  readonly assistantText: string;
  readonly assistantBytes: number;
  readonly subagentFanout: boolean;
  readonly estimatedUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens: number;
    readonly totalTokens: number;
  };
}

const SYNTHETIC_PATHS = [
  "packages/core/src/scheduler.ts",
  "packages/core/src/storage-engine.ts",
  "packages/core/src/stream-cursor.ts",
  "packages/core/src/state-machine.ts",
  "packages/core/src/wal-reader.ts",
  "packages/net/src/uds-transport.ts",
  "packages/net/src/sse-framer.ts",
  "packages/ui/src/timeline-view.tsx",
] as const;

const SYNTHETIC_COMMANDS = [
  "bun test packages/core/src/state-machine.test.ts",
  "bun run check:types",
  "git diff --stat HEAD~1",
  "rg -n \"transitionTable\" packages/core/src",
] as const;

const SYNTHETIC_TOKENS = [
  "cursor",
  "snapshot",
  "commit",
  "epoch",
  "wal",
  "index",
  "flight",
  "handoff",
  "receipt",
  "stream",
  "buffer",
  "digest",
  "lease",
  "guard",
  "delta",
  "verify",
] as const;

const TOOL_CYCLE: readonly AthenaToolName[] = [
  "grep",
  "read_file",
  "search",
  "edit_file",
  "bash",
];

function synthesizeText(prng: SeededPrng, targetBytes: number, prefix: string): string {
  const clamped = Math.max(16, Math.trunc(targetBytes));
  if (prefix.length >= clamped) {
    return prefix.slice(0, clamped);
  }
  const parts: string[] = [prefix];
  let len = prefix.length;
  let lineNo = 1;
  while (len < clamped) {
    const t1 = prng.pick(SYNTHETIC_TOKENS);
    const t2 = prng.pick(SYNTHETIC_TOKENS);
    const t3 = prng.pick(SYNTHETIC_TOKENS);
    const chunk = `\n[${lineNo}] ${t1}.${t2} -> ${t3} ok (${prng.int(10, 999)}us)`;
    parts.push(chunk);
    len += chunk.length;
    lineNo += 1;
  }
  const joined = parts.join("");
  return joined.length > clamped ? joined.slice(0, clamped) : joined;
}

function splitIntoChunks(text: string, chunkCount: number): string[] {
  const count = Math.max(1, Math.min(chunkCount, text.length));
  const chunkSize = Math.max(1, Math.ceil(text.length / count));
  const out: string[] = [];
  for (let offset = 0; offset < text.length; offset += chunkSize) {
    out.push(text.slice(offset, offset + chunkSize));
  }
  return out;
}

export function isAthenaSimProfileName(value: unknown): value is AthenaSimProfileName {
  return typeof value === "string" && (ATHENA_SIM_PROFILE_NAMES as readonly string[]).includes(value);
}

export interface GenerateAthenaTurnPlanOptions {
  readonly seed?: number;
  readonly turnIndex?: number;
  readonly prompt?: string;
  readonly forcePermission?: boolean;
  readonly forceLargeBody?: boolean;
  readonly toolCallCount?: number;
}

/**
 * Generates a 100% deterministic, anonymized Athena turn plan matching the
 * target Nanocode size profile or `opus-workday` shape.
 */
export function generateAthenaTurnPlan(
  profile: AthenaSimProfileName,
  options: GenerateAthenaTurnPlanOptions = {},
): AthenaTurnPlan {
  const spec = ATHENA_SIM_PROFILES[profile];
  const seed = options.seed ?? 0x51a7e0a1;
  const turnIndex = options.turnIndex ?? 0;
  const prng = new SeededPrng((seed ^ ((turnIndex + 1) * 0x9e3779b1)) >>> 0);

  const thinkingBytes = prng.int(spec.thinkingMinBytes, spec.thinkingMaxBytes);
  const thinkingText = synthesizeText(
    prng,
    thinkingBytes,
    `Athena reasoning (${profile}#${turnIndex}): analyzing invariant boundaries and execution plan.`,
  );
  const thinkingChunkCount = thinkingBytes >= 64 * 1024 ? 12 : thinkingBytes >= 4 * 1024 ? 6 : 3;
  const thinkingChunks = splitIntoChunks(thinkingText, thinkingChunkCount);

  const toolCount = options.toolCallCount !== undefined
    ? Math.max(0, Math.trunc(options.toolCallCount))
    : prng.int(spec.toolCallsMin, spec.toolCallsMax);

  const toolCalls: AthenaToolCallPlan[] = [];
  let totalToolBytes = 0;
  for (let i = 0; i < toolCount; i += 1) {
    const toolName = TOOL_CYCLE[(turnIndex + i) % TOOL_CYCLE.length]!;
    const filePath = prng.pick(SYNTHETIC_PATHS);
    const isLarge =
      (options.forceLargeBody && i === 0)
      || prng.chance(spec.largeOutputProbability);
    const outputBytes = isLarge
      ? prng.int(70 * 1024, 140 * 1024)
      : prng.int(
          Math.min(spec.minPayloadBytes, 256),
          Math.min(spec.maxPayloadBytes, 16 * 1024),
        );

    const requiresPermission =
      (options.forcePermission === true && i === 0)
      || (options.forcePermission !== false
        && (toolName === "bash" || toolName === "edit_file")
        && prng.chance(spec.permissionProbability));

    const input: Record<string, unknown> =
      toolName === "bash"
        ? { command: prng.pick(SYNTHETIC_COMMANDS), cwd: "/workspace/synthetic-project" }
        : toolName === "grep" || toolName === "search"
          ? { query: prng.pick(SYNTHETIC_TOKENS), path: filePath }
          : toolName === "edit_file"
            ? { path: filePath, linesChanged: prng.int(4, 120) }
            : { path: filePath, startLine: 1, endLine: prng.int(40, 240) };

    const outputText = synthesizeText(
      prng,
      outputBytes,
      `[athena:${toolName}] ${filePath} ->`,
    );
    totalToolBytes += outputText.length;

    toolCalls.push({
      callId: `tc_${turnIndex}_${i}`,
      toolName,
      input,
      requiresPermission,
      ...(requiresPermission
        ? {
            permissionTitle: `Allow ${toolName} on ${filePath}`,
            permissionScopeHint: toolName === "bash" ? "workspace:exec" : `file:${filePath}`,
          }
        : {}),
      outputText,
      outputBytes: outputText.length,
    });
  }

  const promptHint = (options.prompt ?? "synthetic task").slice(0, 80).replace(/\s+/gu, " ");
  const assistantLarge = options.forceLargeBody === true || profile === "large-body";
  const assistantBytes = assistantLarge
    ? prng.int(72 * 1024, 130 * 1024)
    : prng.int(spec.minPayloadBytes, Math.min(spec.maxPayloadBytes, 12 * 1024));
  const assistantText = synthesizeText(
    prng,
    assistantBytes,
    `Athena (${profile}#${turnIndex}) completed "${promptHint}" with ${toolCalls.length} tool call(s).`,
  );
  const assistantChunkCount = assistantBytes >= 64 * 1024 ? 10 : 4;
  const assistantChunks = splitIntoChunks(assistantText, assistantChunkCount);
  const subagentFanout = prng.chance(spec.subagentFanoutProbability);

  const inputTokens = Math.max(64, Math.round((promptHint.length + totalToolBytes) / 4));
  const outputTokens = Math.max(32, Math.round((thinkingText.length + assistantText.length) / 4));
  const cachedInputTokens = Math.round(inputTokens * 0.45);

  return {
    profile,
    seed,
    turnIndex,
    thinkingChunks,
    thinkingBytes: thinkingText.length,
    toolCalls,
    assistantChunks,
    assistantText,
    assistantBytes: assistantText.length,
    subagentFanout,
    estimatedUsage: {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
}

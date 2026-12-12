import {
  DEFAULT_SANDBOX_RETURN_BYTES,
  runSandboxedFunction,
  type SandboxFunction,
  type SandboxRun,
} from "@openscout/runtime";
import { ORCHESTRATION_ROLE_IDS } from "@openscout/protocol";

export type ScoutCodeDescribeSection = "all" | "providers" | "ask";

const DEFAULT_CODE_MODE_TIMEOUT_MS = 30_000;
const MIN_CODE_MODE_TIMEOUT_MS = 1_000;
const MAX_CODE_MODE_TIMEOUT_MS = 120_000;
const DEFAULT_CODE_MODE_SLICE_MS = 150;
const DEFAULT_CODE_MODE_HOST_CALLS = 25;

const PROVIDERS_DTS = `
type OrchestrationRoleId = ${ORCHESTRATION_ROLE_IDS.map((role) => JSON.stringify(role)).join(" | ")};
type RoutingBias = "capability" | "balanced" | "quota";

interface ScoutProvidersApi {
  /** Self quota balance, quiet posture (expansive | steady | surgical | conserve | null), peer headroom, and active watches. */
  status(opts?: { refresh?: boolean }): Promise<{
    schema: "scout.providers-status/v1";
    self: {
      resolution: "resolved" | "unresolved" | "ambiguous";
      providerId: string | null;
      poolId: string | null;
      availability: string;
      pacing: string;
      confidence: "fresh" | "stale" | "unknown";
      posture: "expansive" | "steady" | "surgical" | "conserve" | null;
      postureSummary: string;
      minimumRemainingPercent: number | null;
      bindingWindow: string | null;
      nextResetIn: string;
      reason: string;
    };
    peers: Array<{ providerId: string; label: string; posture: string | null; minimumRemainingPercent: number | null; bindingWindow: string | null; nextResetIn: string; independentCapacityProven: boolean }>;
    watches: Array<{ id: string; providerId: string; when: { remainingBelow: number }; note: string; status: string }>;
  }>;

  /** Compare self vs peer models for a dispatch role using model taste + live pacing. */
  advise(opts: { role: OrchestrationRoleId; bias?: RoutingBias; refresh?: boolean }): Promise<{
    schema: "scout.provider-advice/v1";
    role: OrchestrationRoleId;
    bias: RoutingBias;
    recommendation: "stay" | "delegate" | "insufficient_evidence";
    rationale: string;
    selfScore: number | null;
    scoreDelta: number | null;
    posture: "expansive" | "steady" | "surgical" | "conserve" | null;
    bestAlternative: { label: string; route: { providerId: string; harness: string; model: string; effort?: string; profile?: string }; score: number; posture: string | null; rationale: string } | null;
  }>;

  /** Register a durable one-shot self-scoped guardrail watch. Fires immediately if already below threshold. */
  watch(opts: { remainingBelow: number; note: string; ttlMinutes?: number }): Promise<{
    registered: boolean;
    watch?: { id: string; status: string; providerId: string; when: { remainingBelow: number }; note: string };
    immediateBreach?: { watchId: string; observedRemainingPercent: number; bindingWindow: string; quotedNote: string; origin: "agent_quota_watch" } | null;
    error?: string;
  }>;

  /** Cancel an active quota watch by id. */
  unwatch(id: string): Promise<{ cancelled: boolean; reason?: string }>;
}
`.trim();

const ASK_DTS = `
interface ScoutAskApi {
  /** Delegate a task to another agent, harness/model, launch profile, crew role, or remote mesh host. */
  ask(input: {
    body: string;
    to?: string;
    projectPath?: string;
    harness?: string;
    model?: string;
    reasoningEffort?: string;
    profile?: string;
    role?: string;
    on?: string;
    replyMode?: "inline" | "notify" | "none";
    timeoutSeconds?: number;
  }): Promise<Record<string, unknown>>;

  /** Bounded wait for a previously-dispatched Scout flight or invocation id. */
  wait(input: { flightId: string; timeoutSeconds?: number }): Promise<Record<string, unknown>>;

  /** Search live Scout agents and mesh machines. */
  agents(input?: { query?: string; limit?: number }): Promise<Record<string, unknown>>;

  /** Inspect current Scout sender identity, detected harness, and broker URL. */
  whoami(): Promise<Record<string, unknown>>;
}
`.trim();

export function describeScoutCodeApi(section: ScoutCodeDescribeSection = "all"): string {
  const header = [
    "// Scout Code Mode (QuickJS WASM sandbox — no filesystem, network, process, or imports).",
    "// Write an async snippet body (auto-wrapped) OR `export default async ({ scout }) => ...`.",
    "// Return any JSON value (<= 64 KB) or use console.log(...).",
  ].join("\n");

  if (section === "providers") {
    return `${header}\n\n${PROVIDERS_DTS}\n\ndeclare const scout: { providers: ScoutProvidersApi };`;
  }
  if (section === "ask") {
    return `${header}\n\n${ASK_DTS}\n\ndeclare const scout: ScoutAskApi;`;
  }
  return [
    header,
    "",
    PROVIDERS_DTS,
    "",
    ASK_DTS,
    "",
    "declare const scout: ScoutAskApi & { providers: ScoutProvidersApi };",
  ].join("\n");
}

const HAS_EXPORT_DEFAULT = /(?:^|[\r\n;])\s*export\s+default\b/u;

/**
 * Wrap a bare async snippet in an ES module default export so agents can write
 * either concise bodies (`const s = await scout.providers.status(); return s;`)
 * or full modules (`export default async ({ scout }) => ...`).
 */
export function wrapCodeModeSnippet(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) {
    throw new Error("code must be a non-empty JavaScript snippet or ES module");
  }
  if (HAS_EXPORT_DEFAULT.test(trimmed)) {
    return trimmed;
  }
  return `export default async function ({ scout, data }) {\n${trimmed}\n}`;
}

export async function runScoutCodeMode(input: {
  code: string;
  scout: Record<string, SandboxFunction>;
  data?: Record<string, unknown>;
  timeoutMs?: number;
  maxReturnBytes?: number;
  hostCalls?: number;
  workerUrl?: URL;
}): Promise<SandboxRun> {
  const wrapped = wrapCodeModeSnippet(input.code);
  const requestedTimeout = input.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS;
  const timeoutMs = Math.min(
    MAX_CODE_MODE_TIMEOUT_MS,
    Math.max(MIN_CODE_MODE_TIMEOUT_MS, Math.round(requestedTimeout)),
  );
  return runSandboxedFunction({
    code: wrapped,
    data: input.data ?? {},
    scout: input.scout,
    captureReturnValue: true,
    maxReturnBytes: input.maxReturnBytes ?? DEFAULT_SANDBOX_RETURN_BYTES,
    limits: {
      timeoutMs,
      sliceMs: DEFAULT_CODE_MODE_SLICE_MS,
      hostCalls: input.hostCalls ?? DEFAULT_CODE_MODE_HOST_CALLS,
    },
    workerUrl: input.workerUrl,
  });
}

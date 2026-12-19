/**
 * One prompt, one answer, on a local harness: a title, a summary, a caption, a
 * classification. One call, safe by default, and honest about what each
 * harness can do.
 *
 * Defaults: no tools (or the least a harness allows), none of the user's MCP
 * servers, nothing written to the harness's session history, subscription
 * billing only, a fresh temporary working directory, and a 90-second limit.
 * A setting a harness cannot honour throws `unsupported_option` before
 * anything starts. It is never ignored.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
  createLocalAgentClient,
  removeLocalCodexSessionFiles,
  type LocalAgentHarness,
  type LocalAgentUsage,
} from "./index.js";

/** What `run()` may use. `least` is the tightest level the harness offers. */
export type RunTools = "none" | "read" | "least";
export type ToolLevel = "none" | "read" | "ask-denied";

export type RunOptions = {
  harness: LocalAgentHarness;
  input: string;
  systemPrompt?: string;
  /** Images sent with the input, base64. Only harnesses whose capabilities list images take them. */
  images?: Array<{ mimeType: string; data: string }>;
  model?: string;
  /** Reasoning effort as the harness names it (`low`, `medium`, `high`, …). The harness validates it. */
  effort?: string;
  /** Default "least". */
  tools?: RunTools;
  /** "none" keeps the user's MCP servers out of the call. Default "none". */
  mcp?: "none" | "inherit";
  /** "none" writes nothing to the harness's own session history. Default "none". */
  history?: "none" | "keep";
  /** "subscription" removes the harness's API-key variables from its environment. Default "subscription". */
  billing?: "subscription" | "any";
  /** Default: a temporary directory, removed afterwards. */
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Default 90 seconds. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type RunResult = {
  text: string;
  harness: LocalAgentHarness;
  /** The model the harness reported, or the one asked for. */
  model?: string;
  /** The tool level the call actually ran with. */
  tools: ToolLevel;
  usage?: LocalAgentUsage;
  durationMs: number;
};

export type HarnessErrorKind =
  | "unsupported_option"
  | "not_installed"
  | "exited"
  | "timeout"
  | "aborted"
  | "turn_failed";

export class HarnessError extends Error {
  readonly kind: HarnessErrorKind;
  readonly harness: LocalAgentHarness;

  constructor(kind: HarnessErrorKind, harness: LocalAgentHarness, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HarnessError";
    this.kind = kind;
    this.harness = harness;
  }
}

/** What a harness can honour in `run()`. */
export type RunCapabilities = {
  /** Tool levels it can run with, tightest first. `ask-denied` only refuses tools that ask permission. */
  tools: ToolLevel[];
  mcpNone: boolean;
  historyNone: boolean;
  images: boolean;
  model: boolean;
  effort: boolean;
  /** Environment variables that would bill an API key instead of a subscription. */
  apiKeyEnv: string[];
};

const ACP_ASK_DENIED: Pick<RunCapabilities, "tools" | "mcpNone" | "historyNone" | "images"> = {
  tools: ["ask-denied"],
  mcpNone: false,
  historyNone: false,
  images: false,
};

const CAPABILITIES: Record<string, RunCapabilities> = {
  claude: {
    tools: ["none", "read"],
    mcpNone: true,
    historyNone: true,
    images: true,
    model: true,
    effort: true,
    apiKeyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  },
  codex: {
    // Codex has no tools-off switch; a read-only sandbox with approvals off is its floor.
    tools: ["read"],
    mcpNone: true,
    historyNone: true,
    images: false,
    model: true,
    effort: true,
    apiKeyEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  },
  grok: { ...ACP_ASK_DENIED, model: true, effort: true, apiKeyEnv: ["XAI_API_KEY", "SCOUT_XAI_API_KEY"] },
  "grok-acp": { ...ACP_ASK_DENIED, model: true, effort: true, apiKeyEnv: ["XAI_API_KEY", "SCOUT_XAI_API_KEY"] },
  antigravity: { ...ACP_ASK_DENIED, model: true, effort: true, apiKeyEnv: [] },
  devin: { ...ACP_ASK_DENIED, model: true, effort: false, apiKeyEnv: [] },
  opencode: { ...ACP_ASK_DENIED, model: true, effort: false, apiKeyEnv: [] },
  kimi: { ...ACP_ASK_DENIED, model: false, effort: false, apiKeyEnv: [] },
  cursor: { ...ACP_ASK_DENIED, model: false, effort: false, apiKeyEnv: [] },
};

const NO_CAPABILITIES: RunCapabilities = {
  tools: [],
  mcpNone: false,
  historyNone: false,
  images: false,
  model: false,
  effort: false,
  apiKeyEnv: [],
};

export function runCapabilities(harness: LocalAgentHarness): RunCapabilities {
  return CAPABILITIES[harness] ?? NO_CAPABILITIES;
}

const DEFAULT_TIMEOUT_MS = 90_000;

/** Check every setting against the harness before anything starts. */
function plan(options: RunOptions): { tools: ToolLevel; caps: RunCapabilities } {
  const { harness } = options;
  const caps = runCapabilities(harness);
  const refuse = (what: string): never => {
    throw new HarnessError("unsupported_option", harness, `${harness} cannot ${what} in run().`);
  };

  const wanted = options.tools ?? "least";
  const tools = wanted === "least" ? caps.tools[0] : caps.tools.find((level) => level === wanted);
  if (!tools) {
    refuse(wanted === "least" ? "answer a single prompt" : `run with tools "${wanted}"${caps.tools.length ? ` (it offers ${caps.tools.join(", ")})` : ""}`);
  }
  if ((options.mcp ?? "none") === "none" && !caps.mcpNone) {
    refuse('keep the user\'s MCP servers out; pass mcp: "inherit" to accept them');
  }
  if ((options.history ?? "none") === "none" && !caps.historyNone) {
    refuse('skip writing session history; pass history: "keep" to accept it');
  }
  if (options.images?.length && !caps.images) refuse("take images");
  if (options.model && !caps.model) refuse("choose a model");
  if (options.effort && !caps.effort) refuse("set reasoning effort");
  return { tools: tools as ToolLevel, caps };
}

export const CODEX_RUN_NO_MCP = {
  sandbox: "read-only", approvalPolicy: "never", noMcp: true,
  launchArgs: ["-c", 'web_search="disabled"', "-c", "features.computer_use=false", "-c", "features.browser_use=false"],
} as const;

function adapterOptionsFor(harness: LocalAgentHarness, tools: ToolLevel, options: RunOptions): Record<string, unknown> {
  const mcpNone = (options.mcp ?? "none") === "none";
  const historyNone = (options.history ?? "none") === "none";
  if (harness === "claude") {
    return {
      tools: tools === "none" ? "" : "Read,Grep,Glob",
      slashCommands: false,
      ...(mcpNone ? { strictMcpConfig: true } : {}),
      ...(historyNone ? { persistSession: false } : {}),
    };
  }
  if (harness === "codex") {
    return {
      ...(mcpNone ? CODEX_RUN_NO_MCP : { sandbox: "read-only", approvalPolicy: "never" }),
      ...(historyNone ? { ephemeral: true } : {}),
    };
  }
  // ACP harnesses: refuse every permission request; tools that never ask still run.
  return { permissionMode: "safe_reject" };
}

function classify(harness: LocalAgentHarness, error: unknown): HarnessError {
  if (error instanceof HarnessError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const kind: HarnessErrorKind =
    (error as Error | undefined)?.name === "AbortError" ? "aborted"
      : code === "ENOENT" || /ENOENT|not found|not installed|executable/i.test(message) ? "not_installed"
        : /^Timed out/.test(message) ? "timeout"
          : /exited/.test(message) ? "exited"
            : "turn_failed";
  return new HarnessError(kind, harness, message, { cause: error });
}

export async function run(options: RunOptions): Promise<RunResult> {
  const { harness } = options;
  const { tools, caps } = plan(options);
  const started = Date.now();

  const env: Record<string, string | undefined> = { ...(options.env ?? {}) };
  if ((options.billing ?? "subscription") === "subscription") {
    // Blank rather than unset: adapters merge this over the host's environment,
    // and an empty key reads as no key to every harness here.
    for (const name of caps.apiKeyEnv) env[name] = "";
  }

  const ownCwd = options.cwd ? null : await mkdtemp(join(tmpdir(), "scout-run-"));
  const sessionId = `run-${randomUUID()}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let client: Awaited<ReturnType<typeof createLocalAgentClient>> | undefined;
  try {
    client = await createLocalAgentClient({
      harness,
      cwd: options.cwd ?? ownCwd!,
      sessionId,
      env,
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { reasoningEffort: options.effort } : {}),
      adapterOptions: adapterOptionsFor(harness, tools, options),
      warmth: "lazy",
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const result = await client.turn({
      input: options.input,
      ...(options.images?.length ? { images: options.images } : {}),
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      onPermission: async () => "deny",
    });
    const text = result.text.trim();
    if (!text) throw new HarnessError("turn_failed", harness, `${harness} returned an empty response.`);
    const reportedModel = typeof result.metadata?.model === "string" ? result.metadata.model : undefined;
    return {
      text,
      harness,
      ...(reportedModel ?? options.model ? { model: reportedModel ?? options.model } : {}),
      tools,
      ...(result.usage ? { usage: result.usage } : {}),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    throw classify(harness, error);
  } finally {
    await client?.close().catch(() => undefined);
    if (harness === "codex") await removeLocalCodexSessionFiles(sessionId).catch(() => undefined);
    if (ownCwd) await rm(ownCwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

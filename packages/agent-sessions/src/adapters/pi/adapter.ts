// Pi adapter — persistent process with bidirectional RPC.
//
// Spawns `pi --mode rpc` as a persistent process. The Pi coding agent streams
// structured JSON events for the full turn lifecycle: agent_start, turn_start,
// message_start, message_update (text_delta, tool_use, tool_result, thinking),
// message_end, turn_end, agent_end.
//
// Pi RPC commands:
//   prompt       — send a user message (starts a turn)
//   steer        — add guidance to the running turn, before its next model call
//   follow_up    — queue a message for when the running turn's work is done
//   abort        — interrupt the current turn
//   clear_queue  — drop steers and follow-ups Pi has not consumed (upstream only)
//   get_state    — get session state
//
// Two CLIs answer to `pi`: upstream pi-coding-agent and the omp fork. Both take
// every command above except clear_queue, which is sent only after a
// queue_update event, and the fork does not emit those.
//
// steer and follow_up are only safe during a run. With no run, upstream holds
// the message silently until the next prompt, and the fork starts a run that no
// caller is waiting on. The adapter refuses them itself in that case.
//
// Faithful harness: Pi's extensions, skills, and prompt templates are loaded
// from the project's config unless explicitly disabled. The adapter deliberately
// does not inherit the full environment; it forwards only runtime basics and
// credentials for the selected provider.

import { isRecord, recordValue } from "../../protocol/normalizer.js";
import { StreamingAdapter, type AdapterConfig, type AdapterLiveInputReceipt } from "../../protocol/adapter.js";
import type {
  Action,
  Block,
  BlockStatus,
  Prompt,
  Turn,
} from "../../protocol/primitives.js";
import {
  spawnHarnessProcess,
  type HarnessProcess,
} from "../../runtime/process.js";
import { redactSecrets, registerSecretValue } from "../../secret-redaction.js";
import { SCOUT_USER_SPAWN_STRIPPED_ENV_KEYS, scoutUserSpawnEnvironment } from "../../scout-state-paths.js";

const BASE_PROCESS_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  // Pi-native configuration scope, also used for isolated dispatch validation.
  "PI_CODING_AGENT_DIR",
] as const;

type EnvSource = Record<string, string | undefined>;

type CredentialEnvMapping = {
  outputKey: string;
  sourceKeys?: readonly string[];
};

const PROVIDER_CREDENTIAL_ENV: Record<string, readonly CredentialEnvMapping[]> = {
  anthropic: [
    { outputKey: "ANTHROPIC_API_KEY" },
    { outputKey: "ANTHROPIC_OAUTH_TOKEN" },
  ],
  azure: [
    { outputKey: "AZURE_OPENAI_API_KEY" },
    { outputKey: "AZURE_OPENAI_BASE_URL" },
    { outputKey: "AZURE_OPENAI_RESOURCE_NAME" },
    { outputKey: "AZURE_OPENAI_API_VERSION" },
    { outputKey: "AZURE_OPENAI_DEPLOYMENT_NAME_MAP" },
  ],
  bedrock: [
    { outputKey: "AWS_ACCESS_KEY_ID" },
    { outputKey: "AWS_SECRET_ACCESS_KEY" },
    { outputKey: "AWS_SESSION_TOKEN" },
    { outputKey: "AWS_REGION" },
    { outputKey: "AWS_DEFAULT_REGION" },
    { outputKey: "AWS_PROFILE" },
  ],
  cerebras: [{ outputKey: "CEREBRAS_API_KEY" }],
  gemini: [{ outputKey: "GEMINI_API_KEY" }],
  google: [{ outputKey: "GEMINI_API_KEY" }],
  groq: [{ outputKey: "GROQ_API_KEY" }],
  kimi: [{ outputKey: "KIMI_API_KEY" }],
  minimax: [{
    outputKey: "MINIMAX_API_KEY",
    sourceKeys: ["MINIMAX_API_KEY", "MINIMAX_TOKEN"],
  }],
  mistral: [{ outputKey: "MISTRAL_API_KEY" }],
  moonshot: [{ outputKey: "KIMI_API_KEY" }],
  openai: [{ outputKey: "OPENAI_API_KEY" }],
  openrouter: [{ outputKey: "OPENROUTER_API_KEY" }],
  opencode: [{ outputKey: "OPENCODE_API_KEY" }],
  vercel: [{ outputKey: "AI_GATEWAY_API_KEY" }],
  xai: [{ outputKey: "XAI_API_KEY", sourceKeys: ["XAI_API_KEY", "SCOUT_XAI_API_KEY"] }],
  zai: [{ outputKey: "ZAI_API_KEY" }],
};

function readEnvValue(source: EnvSource | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function copyFirstValue(
  target: Record<string, string>,
  outputKey: string,
  keys: readonly string[],
  sources: readonly EnvSource[],
): void {
  for (const source of sources) {
    for (const key of keys) {
      const value = readEnvValue(source, key);
      if (value) {
        target[outputKey] = value;
        return;
      }
    }
  }
}

function normalizeProvider(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "azure-openai") return "azure";
  if (normalized === "aws" || normalized === "aws-bedrock") return "bedrock";
  if (normalized === "ai-gateway" || normalized === "ai_gateway") return "vercel";
  if (normalized === "grok" || normalized === "x-ai") return "xai";
  return normalized;
}

function inferProviderFromModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes("/")) {
    return normalizeProvider(normalized.split("/", 1)[0]);
  }
  if (normalized.startsWith("minimax")) return "minimax";
  if (normalized.startsWith("grok")) return "xai";
  if (normalized.startsWith("claude")) return "anthropic";
  if (
    normalized.startsWith("gpt")
    || normalized.startsWith("o1")
    || normalized.startsWith("o3")
    || normalized.startsWith("o4")
  ) return "openai";
  if (normalized.startsWith("gemini")) return "google";
  if (normalized.startsWith("mistral") || normalized.startsWith("codestral")) return "mistral";
  return undefined;
}

function normalizePiThinkingLevel(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return normalized.toLowerCase() === "none" ? "off" : normalized;
}

function normalizePiProviderArgument(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  const lowered = normalized.toLowerCase();
  return lowered === "grok" || lowered === "x-ai" ? "xai" : normalized;
}

function selectedProvider(options: AdapterConfig["options"] | undefined): string | undefined {
  const provider = typeof options?.provider === "string" ? options.provider : undefined;
  const model = typeof options?.model === "string" ? options.model : undefined;
  return normalizeProvider(provider) ?? inferProviderFromModel(model);
}

function isLikelySessionFilePath(value: string | undefined): value is string {
  if (!value) return false;
  return value.includes("/") || value.endsWith(".jsonl");
}

const MAX_PI_STDERR_CHARS = 4_096;
const PI_LIVE_INPUT_TIMEOUT_MS = 10_000;

type Fields = Record<string, unknown>;

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function piImages(prompt: Prompt): Array<{ type: "image"; mimeType: string; data: string }> | undefined {
  return prompt.images?.map((img) => ({ type: "image", mimeType: img.mimeType, data: img.data }));
}

function appendBoundedStderr(current: string, line: string): string {
  const next = current ? `${current}\n${line}` : line;
  return next.length <= MAX_PI_STDERR_CHARS
    ? next
    : next.slice(-MAX_PI_STDERR_CHARS);
}

function summarizePiStderr(stderr: string): string {
  return stderr.trim().replace(/\s+/gu, " ");
}

export function buildPiLaunchArgs(options: AdapterConfig["options"] = {}): string[] {
  const args = ["--mode", "rpc"];

  const model = options?.["model"] as string | undefined;
  if (model) args.push("--model", model);

  const provider = normalizePiProviderArgument(options?.["provider"] as string | undefined);
  if (provider) args.push("--provider", provider);

  const thinking = normalizePiThinkingLevel(options?.["thinking"] as string | undefined);
  if (thinking) args.push("--thinking", thinking);

  const resume = options?.["resume"] as boolean | undefined;
  if (resume) args.push("--continue");

  // Pi owns its native session ids. Scout's AdapterConfig.sessionId is a
  // control-plane id and must never be forwarded as a Pi CLI flag.
  //
  // An explicit native session reference (id or file) goes on --session, which
  // upstream and the omp fork both read as a value. --resume takes a value only
  // in the fork. Upstream reads it as a bare flag and opens its interactive
  // session picker, even in RPC mode, so the adapter would wait forever.
  const session = options?.["session"] as string | undefined;
  if (session) args.push("--session", session);

  const sessionDir = options?.["sessionDir"] as string | undefined;
  if (sessionDir) args.push("--session-dir", sessionDir);

  const appendSystemPrompt = options?.["appendSystemPrompt"] as string | undefined;
  if (appendSystemPrompt) args.push("--append-system-prompt", appendSystemPrompt);

  const extensions = options?.["extensions"] as string[] | undefined;
  if (extensions) {
    for (const ext of extensions) args.push("--extension", ext);
  }

  const extraArgs = options?.["extraArgs"] as string[] | undefined;
  if (extraArgs) args.push(...extraArgs);

  return args;
}

export function buildPiProcessEnv(
  config: Pick<AdapterConfig, "env" | "options">,
  sourceEnv: EnvSource = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  const sources = [config.env ?? {}, sourceEnv];

  for (const key of BASE_PROCESS_ENV_KEYS) {
    copyFirstValue(env, key, [key], sources);
  }
  // The allow-list carries no instance env; add what any user-facing spawn
  // gets: the client pointer and, from a prod spawner, its genuine overrides.
  const spawnEnv = scoutUserSpawnEnvironment({ ...(sourceEnv as NodeJS.ProcessEnv), ...(config.env ?? {}) });
  for (const key of SCOUT_USER_SPAWN_STRIPPED_ENV_KEYS) {
    const value = spawnEnv[key];
    if (typeof value === "string") env[key] = value;
  }

  const provider = selectedProvider(config.options);
  const credentialMappings = provider ? PROVIDER_CREDENTIAL_ENV[provider] : undefined;
  if (!credentialMappings) {
    return env;
  }

  for (const mapping of credentialMappings) {
    copyFirstValue(env, mapping.outputKey, mapping.sourceKeys ?? [mapping.outputKey], sources);
    registerSecretValue(env[mapping.outputKey], "pi:provider-env");
  }

  return env;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class PiAdapter extends StreamingAdapter {
  // A prompt can run several tool steps. Only turn_end counts each assistant
  // message once (message_end and streaming updates repeat the same usage).
  private promptUsage: Record<string, number> = {};
  private usageTurnId = crypto.randomUUID();
  readonly type = "pi";

  private process: HarnessProcess | null = null;

  // Track streaming blocks for delta accumulation.
  private currentTextBlock: Block | null = null;
  private currentReasoningBlock: Block | null = null;
  private toolBlockByIndex = new Map<number, Block>();
  private toolBlockByToolCallId = new Map<string, Block>();
  private toolOutputByToolCallId = new Map<string, string>();
  private sawStreamingTextInTurn = false;
  private recoveryActivities = new Set<string>();

  // True from agent_start until the run's terminal agent_end.
  private runActive = false;
  // Steers and follow-ups Pi says it holds but has not consumed.
  private queuedInputCount = 0;
  private liveInputTimeoutMs = PI_LIVE_INPUT_TIMEOUT_MS;
  // Commands awaiting their own response. A null reply means the process ended.
  private pendingResponses = new Map<string, (response: Fields | null) => void>();

  constructor(config: AdapterConfig) {
    super(config);
  }

  async start(): Promise<void> {
    const args = buildPiLaunchArgs(this.config.options);
    const model = this.config.options?.["model"] as string | undefined;
    const thinking = normalizePiThinkingLevel(this.config.options?.["thinking"] as string | undefined);
    const sessionPath = this.config.options?.["session"] as string | undefined;
    const sessionDir = this.config.options?.["sessionDir"] as string | undefined;
    const extensions = this.config.options?.["extensions"] as string[] | undefined;

    // Note: we do NOT pass --no-extensions or --no-skills by default.
    // Faithful harness behavior comes from Pi's project config, not shell-wide
    // credential inheritance.

    const env = buildPiProcessEnv(this.config);
    const selected = selectedProvider(this.config.options);
    this.session.model = model;
    this.session.providerMeta = {
      ...(this.session.providerMeta ?? {}),
      transport: "pi_rpc",
      ...(selected ? { provider: selected } : {}),
      ...(isLikelySessionFilePath(sessionPath) ? { threadPath: sessionPath } : {}),
      ...(sessionDir ? { sessionDir } : {}),
      ...(thinking ? { thinking } : {}),
      ...(extensions?.length ? { extensions: [...extensions] } : {}),
      observeRuntime: {
        source: "pi_rpc",
        entrypoint: "pi --mode rpc",

      },
    };

    const child = await spawnHarnessProcess("pi", args, {
      cwd: this.config.cwd,
      env,
      ownedGroup: true,
    });
    this.process = child;

    this.readStdout();
    let stderr = "";
    let resolveStderrEnd: () => void = () => undefined;
    const stderrEnded = new Promise<void>((resolve) => {
      resolveStderrEnd = resolve;
    });
    child.readStderrLines(
      (line) => {
        stderr = appendBoundedStderr(stderr, line);
      },
      resolveStderrEnd,
    );

    child.onError((error) => {
      if (this.process === child && this.session.status !== "closed") {
        this.emit("error", error);
        this.setStatus("error");
      }
    });
    child.onExit((code, signal) => {
      if (this.process === child) this.endRun();
      void stderrEnded.then(() => {
        if (this.process !== child || this.session.status === "closed") {
          return;
        }
        const detail = redactSecrets(summarizePiStderr(stderr));
        this.emit("error", new Error(
          `pi exited`
          + (code !== null ? ` with code ${code}` : "")
          + (signal ? ` (${signal})` : "")
          + (detail ? `: ${detail}` : ""),
        ));
        this.setStatus("error");
      });
    });

    this.setStatus("active");
    this.updateSessionProviderMeta({
      launchCommand: "pi --mode rpc",
      ...(typeof this.process.pid === "number" ? { processId: this.process.pid } : {}),
    });
    this.requestState();
  }

  send(prompt: Prompt): void {
    this.updateSessionProviderMeta({
      turnPhase: "queued",
      lastPromptAt: new Date().toISOString(),
    });
    this.sendRPC({
      type: "prompt",
      message: prompt.text,
      images: piImages(prompt),
    });
  }

  steer(prompt: Prompt): Promise<AdapterLiveInputReceipt> {
    return this.sendLiveInput("steer", prompt);
  }

  followUp(prompt: Prompt): Promise<AdapterLiveInputReceipt> {
    return this.sendLiveInput("follow_up", prompt);
  }

  interrupt(): void {
    // An abort leaves the queue in place, and Pi would add it to the next prompt.
    this.clearQueuedInput();
    this.sendRPC({ type: "abort" });
    this.runActive = false;
    if (this.currentTurn) {
      this.endTurn(this.currentTurn, "stopped");
    }
    // Between runs (a retry backoff, say) no agent_end follows the abort.
    if (this.session.providerMeta?.turnPhase === "continuing") this.settleRun();
  }

  async shutdown(): Promise<void> {
    const child = this.process;
    this.process = null;
    this.endRun();
    this.setStatus("closed");
    await child?.stopOwnedGroup?.();
  }

  // ---------------------------------------------------------------------------
  // RPC send
  // ---------------------------------------------------------------------------

  private sendRPC(command: Record<string, unknown>): boolean {
    const stdin = this.process?.stdin;
    if (!stdin?.writable) return false;
    stdin.write(JSON.stringify(command) + "\n");
    return true;
  }

  private async sendLiveInput(type: "steer" | "follow_up", prompt: Prompt): Promise<AdapterLiveInputReceipt> {
    const id = `${type}-${crypto.randomUUID()}`;
    if (!this.runActive || !this.sendRPC({ id, type, message: prompt.text, images: piImages(prompt) })) {
      return { ok: false, reason: "no_active_turn", detail: `Pi has no active turn to take a ${type}.` };
    }

    return new Promise((resolve) => {
      const settle = (receipt: AdapterLiveInputReceipt) => {
        clearTimeout(timer);
        this.pendingResponses.delete(id);
        resolve(receipt);
      };
      const timer = setTimeout(() => settle({
        ok: false,
        reason: "unconfirmed",
        detail: `Pi did not confirm the ${type} within ${this.liveInputTimeoutMs}ms.`,
      }), this.liveInputTimeoutMs);
      this.pendingResponses.set(id, (response) => settle(this.liveInputReceipt(type, response)));
    });
  }

  // Runs as the response is read, so runActive still describes that moment.
  private liveInputReceipt(type: "steer" | "follow_up", response: Fields | null): AdapterLiveInputReceipt {
    if (!response) {
      return { ok: false, reason: "unconfirmed", detail: `The Pi process ended before it confirmed the ${type}.` };
    }
    if (!response.success) {
      return { ok: false, reason: "refused", detail: `Pi refused the ${type}: ${String(response.error ?? "no reason given")}` };
    }
    if (recordValue(response.data)?.disposition === "handled") {
      return { ok: true, detail: `A Pi extension handled the ${type}.` };
    }
    if (!this.runActive) {
      this.clearQueuedInput();
      return { ok: false, reason: "turn_changed", detail: `The Pi turn ended before it could take the ${type}.` };
    }
    return { ok: true, detail: `Pi accepted the ${type}.` };
  }

  private clearQueuedInput(): void {
    if (this.queuedInputCount === 0) return;
    this.queuedInputCount = 0;
    const id = `clear-queue-${crypto.randomUUID()}`;
    // Consume the response: an older Pi without this command must not turn the
    // refusal into a session error.
    this.pendingResponses.set(id, () => this.pendingResponses.delete(id));
    this.sendRPC({ id, type: "clear_queue" });
  }

  private endRun(): void {
    this.runActive = false;
    this.queuedInputCount = 0;
    for (const settle of [...this.pendingResponses.values()]) settle(null);
  }

  private requestState(): void {
    this.sendRPC({ id: `state-${crypto.randomUUID()}`, type: "get_state" });
  }

  // ---------------------------------------------------------------------------
  // Stdout reader
  // ---------------------------------------------------------------------------

  private readStdout(): void {
    this.process?.readStdoutLines(
      (line) => this.handleStdoutLine(line),
      () => {
        if (this.currentTurn && this.currentTurn.status !== "stopped") {
          this.endTurn(this.currentTurn, "completed");
        }
      },
    );
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      this.handleEvent(JSON.parse(trimmed));
    } catch {
      // Ignore malformed harness output.
    }
  }

  // ---------------------------------------------------------------------------
  // Event router — Pi RPC events → Pairing primitives
  // ---------------------------------------------------------------------------

  private handleEvent(event: unknown): void {
    if (!isRecord(event)) return;
    const message = recordValue(event.message);
    switch (event.type) {
      case "turn_start": {
        this.currentTextBlock = null;
        this.currentReasoningBlock = null;
        this.toolBlockByIndex.clear();
        this.toolBlockByToolCallId.clear();
        this.toolOutputByToolCallId.clear();
        this.sawStreamingTextInTurn = false;

        const turn: Turn = {
          id: crypto.randomUUID(),
          sessionId: this.session.id,
          status: "started",
          startedAt: new Date().toISOString(),
          blocks: [],
        };
        this.currentTurn = turn;
        this.updateSessionProviderMeta({ turnPhase: "running" });
        this.emit("event", { event: "turn:start", sessionId: this.session.id, turn });
        break;
      }

      case "turn_end": {
        this.handleTurnEndPayload(event, message);
        const raw = message?.role === "assistant" && recordValue(message.usage);
        if (raw) {
          for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoningOutputTokens"]) {
            const count = raw[key];
            if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
              this.promptUsage[key] = (this.promptUsage[key] ?? 0) + count;
            }
          }
          const total = raw.totalTokens ?? [raw.input, raw.output, raw.cacheRead, raw.cacheWrite]
            .reduce<number>((sum, count) => sum + (typeof count === "number" ? count : 0), 0);
          if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) this.promptUsage.totalTokens = (this.promptUsage.totalTokens ?? 0) + total;
          const cost = recordValue(raw.cost)?.total;
          if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
            this.promptUsage.estimatedUsd = (this.promptUsage.estimatedUsd ?? 0) + cost;
          }
          this.updateSessionProviderMeta({
            usage: {
              ...this.promptUsage,
              provider: message.provider,
              model: message.model,
              billingMode: raw.billingMode ?? message.billingMode,
              planType: raw.planType ?? message.planType,
            },
            usageTurnId: this.usageTurnId,
          });
        }
        this.closeOpenBlocks();
        if (this.currentTurn) {
          this.endTurn(this.currentTurn, message?.stopReason === "error" ? "failed"
            : message?.stopReason === "aborted" ? "stopped" : "completed");
        }
        this.updateSessionProviderMeta({
          turnPhase: "ended",
          ...(typeof message?.stopReason === "string" ? { lastStopReason: message.stopReason } : {}),
        });
        break;
      }

      case "message_update": {
        this.handleMessageUpdate(event, message);
        break;
      }

      case "message": {
        this.handleMessageRecord(event, message);
        break;
      }

      case "message_end": {
        // Close any open blocks when a message ends.
        if (message?.role === "assistant") {
          this.handleMessageRecord(event, message);
          this.closeOpenBlocks();
        }
        break;
      }

      case "message_start": {
        // Extract model info from assistant message start.
        if (message?.role === "assistant" && typeof message.model === "string" && message.model) {
          this.session.model = message.model;
          this.updateSessionMetadataFromMessageRecord(event, message);
        }
        break;
      }

      case "response": {
        // A refused steer is the steer's result, not a failure of the task.
        const settle = typeof event.id === "string" ? this.pendingResponses.get(event.id) : undefined;
        if (settle) {
          settle(event);
          break;
        }
        if (event.command === "get_state" && event.success && isRecord(event.data)) {
          this.updateSessionMetadataFromState(event.data);
          break;
        }
        // RPC response — check for errors.
        if (!event.success && event.error) {
          if (this.currentTurn) {
            this.emitError(this.currentTurn, String(event.error));
          }
          this.emit("error", new Error(String(event.error)));
        }
        break;
      }

      case "agent_start": {
        this.runActive = true;
        this.promptUsage = {};
        this.usageTurnId = crypto.randomUUID();
        this.updateSessionProviderMeta({ turnPhase: "agent_start", usage: undefined, observeUsage: undefined, usageTurnId: undefined });
        this.setStatus("active");
        break;
      }

      case "auto_retry_start":
      case "auto_compaction_start": {
        this.recoveryActivities.add(event.type);
        this.updateSessionProviderMeta({ turnPhase: "recovering" });
        break;
      }
      case "auto_retry_end":
      case "auto_compaction_end": {
        this.recoveryActivities.delete(event.type.replace(/_end$/, "_start"));
        break;
      }
      case "agent_end": {
        // The fork marks a run it will continue with isTerminal. Upstream marks
        // only retries, but also goes on while input is queued unless aborted.
        const continues = event.willRetry === true
          || this.recoveryActivities.size > 0
          || (this.runActive && this.queuedInputCount > 0);
        if (event.isTerminal === false || (event.isTerminal !== true && continues)) {
          this.updateSessionProviderMeta({ turnPhase: "continuing" });
          break;
        }
        this.settleRun();
        break;
      }
      case "agent_settled": {
        // Upstream's last word on a run. It matters only if the agent_end above
        // expected Pi to go on and Pi did not.
        if (this.session.providerMeta?.turnPhase === "continuing") this.settleRun();
        break;
      }

      case "queue_update": {
        const queued = [event.steering, event.followUp].filter(Array.isArray);
        const pendingMessageCount = queued.length > 0
          ? queued.reduce((total, messages) => total + messages.length, 0)
          : typeof event.pendingMessageCount === "number" ? event.pendingMessageCount : undefined;
        if (pendingMessageCount === undefined) break;
        this.queuedInputCount = pendingMessageCount;
        this.updateSessionProviderMeta({ pendingMessageCount });
        break;
      }

      case "tool_execution_start":
        this.handleToolExecutionStart(event);
        break;

      case "tool_execution_update":
        this.handleToolExecutionUpdate(event);
        break;

      case "tool_execution_end":
        this.handleToolExecutionEnd(event);
        break;

      case "extension_ui_request": {
        // Background dispatch cannot safely choose provider/login/approval
        // answers on the operator's behalf. Fail explicitly, never fabricate
        // consent or let a first-run dialog strand a tracked flight.
        if (typeof event.method === "string" && ["select", "confirm", "input", "editor", "custom"].includes(event.method)) {
          this.emit("error", new Error(
            "Pi extension requires interactive setup: "
            + String(event.title ?? event.method)
            + ". Run pi in this project, complete the extension setup, then retry scout ask --harness pi.",
          ));
          void this.shutdown();
        }
        break;
      }

      // Compaction/retry and non-interactive UI notifications are session-level
      // details; they remain owned by Pi.
    }
  }

  private settleRun(): void {
    this.recoveryActivities.clear();
    this.runActive = false;
    this.updateSessionProviderMeta({ turnPhase: "idle", lastCompletedAt: new Date().toISOString() });
    this.requestState();
    this.setStatus("idle");
  }

  // ---------------------------------------------------------------------------
  // Message update handler — the core streaming logic
  // ---------------------------------------------------------------------------

  private handleMessageUpdate(event: Fields, message: Fields | undefined): void {
    if (!this.currentTurn) return;

    const ame = recordValue(event.assistantMessageEvent);
    if (!ame) return;
    if (message?.role === "assistant") {
      this.updateSessionMetadataFromMessageRecord(event, message);
    }

    const contentIndex = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;
    const delta = stringField(ame.delta) ?? "";
    const slot = typeof ame.type === "string" && ame.type.startsWith("text_")
      ? "currentTextBlock" : "currentReasoningBlock";
    switch (ame.type) {
      case "text_start":
      case "thinking_start":
        if (ame.type === "text_start") this.sawStreamingTextInTurn = true;
        this[slot] = this.startBlock(this.currentTurn, {
          type: ame.type === "text_start" ? "text" : "reasoning", text: "", status: "streaming",
        });
        break;
      case "text_delta":
      case "thinking_delta": {
        if (ame.type === "text_delta") this.sawStreamingTextInTurn = true;
        const block = this[slot];
        if (block) this.emit("event", {
          event: "block:delta", sessionId: this.session.id, turnId: this.currentTurn.id,
          blockId: block.id, text: delta,
        });
        break;
      }
      case "text_end":
      case "thinking_end": {
        const block = this[slot];
        if (block) this.emitBlockEnd(this.currentTurn, block, "completed");
        this[slot] = null;
        break;
      }
      case "tool_start":
      case "toolcall_start":
      case "toolcall_end": {
        const { id, name, input } = this.toolCallFromAssistantEvent(ame, message);
        if (ame.type === "toolcall_end" || id || name) {
          this.ensureToolActionBlock({ contentIndex, toolCallId: id, toolName: name, input });
        }
        break;
      }
      // toolcall_delta streams arguments, not user-visible output.
      case "tool_delta":
      case "tool_result_start":
      case "tool_result_delta": {
        const block = this.toolBlockByIndex.get(contentIndex);
        if (block && (delta || ame.type === "tool_delta")) this.emit("event", {
          event: "block:action:output", sessionId: this.session.id, turnId: this.currentTurn.id,
          blockId: block.id, output: delta,
        });
        break;
      }
      case "tool_end":
      case "tool_result_end": {
        const block = this.toolBlockByIndex.get(contentIndex);
        if (!block) break;
        const failed = ame.type === "tool_result_end" && recordValue(ame.content)?.is_error;
        const status = failed ? "failed" : "completed";
        this.emit("event", {
          event: "block:action:status", sessionId: this.session.id, turnId: this.currentTurn.id,
          blockId: block.id, status,
        });
        this.emitBlockEnd(this.currentTurn, block, status);
        this.deleteToolBlock(block);
        break;
      }
    }
  }

  private handleTurnEndPayload(event: Fields, message: Fields | undefined): void {
    if (this.currentTurn && typeof message?.errorMessage === "string") {
      this.emitError(this.currentTurn, message.errorMessage);
    }
    if (message?.role === "assistant") {
      this.handleMessageRecord(event, message);
      this.updateSessionMetadataFromMessageRecord(event, message);
    }
    if (Array.isArray(event.toolResults)) {
      for (const result of event.toolResults) {
        if (isRecord(result)) this.handleToolResultMessage(result);
      }
    }
  }

  private handleToolExecutionStart(event: Fields): void {
    if (!this.currentTurn) return;
    this.ensureToolActionBlock({
      toolCallId: stringField(event.toolCallId),
      toolName: stringField(event.toolName),
      input: event.args,
    });
  }

  private handleToolExecutionUpdate(event: Fields): void {
    if (!this.currentTurn) return;
    const toolCallId = stringField(event.toolCallId);
    const block = toolCallId ? this.toolBlockByToolCallId.get(toolCallId) : undefined;
    if (!block || !toolCallId) return;
    const output = this.textFromToolResultLike(event.partialResult ?? event.result);
    this.emitToolOutputDelta(block, toolCallId, output);
  }

  private handleToolExecutionEnd(event: Fields): void {
    if (!this.currentTurn) return;
    const toolCallId = stringField(event.toolCallId);
    const block = toolCallId ? this.toolBlockByToolCallId.get(toolCallId) : undefined;
    if (!block || !toolCallId) return;
    const output = this.textFromToolResultLike(event.result ?? event.finalResult ?? event.partialResult);
    this.emitToolOutputDelta(block, toolCallId, output);
    const result = recordValue(event.result);
    const failed = Boolean(event.isError)
      || Boolean(result?.isError)
      || Boolean(result?.is_error)
      || (typeof event.exitCode === "number" && event.exitCode !== 0);
    this.emit("event", {
      event: "block:action:status",
      sessionId: this.session.id,
      turnId: this.currentTurn.id,
      blockId: block.id,
      status: failed ? "failed" : "completed",
      meta: {
        ...(typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}),
      },
    });
    this.emitBlockEnd(this.currentTurn, block, failed ? "failed" : "completed");
    this.deleteToolBlock(block, toolCallId);
  }

  private handleToolResultMessage(message: Fields): void {
    if (!this.currentTurn || message?.role !== "toolResult") return;
    const toolCallId = stringField(message.toolCallId);
    const block = toolCallId ? this.toolBlockByToolCallId.get(toolCallId) : undefined;
    if (!block || !toolCallId) return;
    const output = this.textFromToolResultLike(message);
    this.emitToolOutputDelta(block, toolCallId, output);
    const failed = Boolean(message.isError) || Boolean(message.is_error);
    this.emit("event", {
      event: "block:action:status",
      sessionId: this.session.id,
      turnId: this.currentTurn.id,
      blockId: block.id,
      status: failed ? "failed" : "completed",
    });
    this.emitBlockEnd(this.currentTurn, block, failed ? "failed" : "completed");
    this.deleteToolBlock(block, toolCallId);
  }

  private ensureToolActionBlock(params: {
    contentIndex?: number;
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
  }): Block | null {
    if (!this.currentTurn) return null;

    const existing = params.toolCallId
      ? this.toolBlockByToolCallId.get(params.toolCallId)
      : params.contentIndex !== undefined
        ? this.toolBlockByIndex.get(params.contentIndex)
        : undefined;
    if (existing) {
      if (params.contentIndex !== undefined) {
        this.toolBlockByIndex.set(params.contentIndex, existing);
      }
      if (params.toolCallId) {
        this.toolBlockByToolCallId.set(params.toolCallId, existing);
      }
      return existing;
    }

    const toolName = params.toolName?.trim() || "unknown";
    const toolCallId = params.toolCallId?.trim() || crypto.randomUUID();
    const block = this.startBlock(this.currentTurn, {
      type: "action",
      action: this.buildAction(toolName, toolCallId, params.input),
      status: "streaming",
    });

    if (params.contentIndex !== undefined) {
      this.toolBlockByIndex.set(params.contentIndex, block);
    }
    this.toolBlockByToolCallId.set(toolCallId, block);
    return block;
  }

  private buildAction(toolName: string, toolCallId: string, input: unknown): Action {
    const normalizedInput = this.normalizeToolInput(input);
    if (toolName === "edit" || toolName === "write") {
      return {
        kind: "file_change",
        path: this.stringProperty(normalizedInput, "file_path")
          ?? this.stringProperty(normalizedInput, "path")
          ?? "",
        diff: "",
        status: "running",
        output: "",
      };
    }
    if (toolName === "bash") {
      return {
        kind: "command",
        command: this.stringProperty(normalizedInput, "command") ?? "",
        status: "running",
        output: "",
      };
    }
    return {
      kind: "tool_call",
      toolName,
      toolCallId,
      input: normalizedInput,
      status: "running",
      output: "",
    };
  }

  private normalizeToolInput(input: unknown): unknown {
    if (typeof input !== "string") return input;
    const trimmed = input.trim();
    if (!trimmed) return input;
    try {
      return JSON.parse(trimmed);
    } catch {
      return input;
    }
  }

  private stringProperty(input: unknown, key: string): string | undefined {
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    const value = (input as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  }

  private toolCallFromAssistantEvent(ame: Fields, message: Fields | undefined): { id?: string; name?: string; input?: unknown } {
    const content: unknown[] = Array.isArray(message?.content) ? message.content : [];
    const byIndex = typeof ame.contentIndex === "number" ? content[ame.contentIndex] : undefined;
    const byType = content.find(part => recordValue(part)?.type === "toolCall");
    const candidate = [ame.content, ame.toolCall, byIndex, byType, ame.partial]
      .map(recordValue)
      .find(part => part && (typeof part.id === "string" || typeof part.name === "string"
        || part.input !== undefined || part.arguments !== undefined));
    return {
      id: stringField(candidate?.id) ?? stringField(ame.id),
      name: stringField(candidate?.name) ?? stringField(ame.name),
      input: candidate?.input ?? candidate?.arguments ?? ame.input ?? ame.arguments,
    };
  }

  private textFromToolResultLike(value: unknown): string {
    if (typeof value === "string") return value;
    if (!isRecord(value)) return "";
    if (typeof value.output === "string") return value.output;
    if (typeof value.stdout === "string") return value.stdout;
    if (typeof value.text === "string") return value.text;
    const content = value.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          if (!part || typeof part !== "object") return "";
          if (typeof part.text === "string") return part.text;
          if (typeof part.content === "string") return part.content;
          return "";
        })
        .filter(Boolean)
        .join("");
    }
    return "";
  }

  private emitToolOutputDelta(block: Block, toolCallId: string, output: string): void {
    if (!this.currentTurn || !output) return;
    const previous = this.toolOutputByToolCallId.get(toolCallId) ?? "";
    const delta = output.startsWith(previous) ? output.slice(previous.length) : output;
    this.toolOutputByToolCallId.set(toolCallId, output);
    if (!delta) return;
    this.emit("event", {
      event: "block:action:output",
      sessionId: this.session.id,
      turnId: this.currentTurn.id,
      blockId: block.id,
      output: delta,
    });
  }

  private deleteToolBlock(block: Block, toolCallId?: string): void {
    if (toolCallId) {
      this.toolBlockByToolCallId.delete(toolCallId);
      this.toolOutputByToolCallId.delete(toolCallId);
    }
    for (const [index, candidate] of this.toolBlockByIndex) {
      if (candidate.id === block.id) {
        this.toolBlockByIndex.delete(index);
      }
    }
  }

  private handleMessageRecord(event: Fields, message: Fields | undefined): void {
    if (!this.currentTurn || message?.role !== "assistant") {
      return;
    }

    this.updateSessionMetadataFromMessageRecord(event, message);
    if (this.sawStreamingTextInTurn) {
      return;
    }

    const text = this.assistantTextFromMessage(message);
    if (!text.trim()) {
      return;
    }

    const block = this.startBlock(this.currentTurn, {
      type: "text",
      text: "",
      status: "streaming",
    });
    this.emit("event", {
      event: "block:delta",
      sessionId: this.session.id,
      turnId: this.currentTurn.id,
      blockId: block.id,
      text,
    });
    this.emitBlockEnd(this.currentTurn, block, "completed");
  }

  private assistantTextFromMessage(message: Fields): string {
    const content = message?.content;
    if (typeof content === "string") {
      return content;
    }
    if (!Array.isArray(content)) {
      return "";
    }
    return content
      .map((part) => {
        if (!part || typeof part !== "object") return "";
        if ((part.type === "text" || part.type === "output_text") && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  private updateSessionMetadataFromMessageRecord(event: Fields, message: Fields): void {
    const model = typeof event.model === "string"
      ? event.model
      : stringField(message.model);
    const provider = typeof event.provider === "string"
      ? event.provider
      : stringField(message.provider);

    const usage = this.observeUsageFromMessage(message);

    if (!model && !provider && !usage) {
      return;
    }

    if (model) {
      this.session.model = model;
    }
    this.updateSessionProviderMeta({
      ...(provider ? { provider } : {}),
      observeRuntime: {
        source: "pi_rpc",
        ...(model ? { model } : {}),
        ...(provider ? { modelProvider: provider } : {}),
      },
      ...(usage ? { observeUsage: usage } : {}),
    });
  }

  // Pi normalizes every provider response (xAI/Grok included, via the
  // OpenAI-compatible completions path in pi-ai) into a single Usage shape:
  //   { input, output, cacheRead, cacheWrite, totalTokens, cost }
  // where `input` is the non-cached prompt portion and `output` already folds
  // reasoning tokens in. We project that into the observe-usage metadata shape
  // the web Tokens panel + context gauge read off providerMeta.observeUsage,
  // merging onto whatever is already there so repeated assistant messages keep
  // the latest cumulative figures. Only fields actually reported are emitted.
  private observeUsageFromMessage(message: Fields): Record<string, unknown> | undefined {
    const raw = message.usage;
    if (!isRecord(raw)) {
      return undefined;
    }

    const num = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

    const inputTokens = num(raw.input);
    const outputTokens = num(raw.output);
    const cacheReadInputTokens = num(raw.cacheRead);
    const cacheCreationInputTokens = num(raw.cacheWrite);
    const totalTokens = num(raw.totalTokens)
      ?? (inputTokens !== undefined || outputTokens !== undefined
        ? (inputTokens ?? 0)
          + (outputTokens ?? 0)
          + (cacheReadInputTokens ?? 0)
          + (cacheCreationInputTokens ?? 0)
        : undefined);
    // Context "used" = the full prompt for the latest turn (non-cached input +
    // cache read + cache write), so the web context gauge can derive load.
    const contextInputTokens = inputTokens !== undefined
      || cacheReadInputTokens !== undefined
      || cacheCreationInputTokens !== undefined
      ? (inputTokens ?? 0) + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0)
      : undefined;

    const usage: Record<string, unknown> = {};
    if (inputTokens !== undefined) usage.inputTokens = inputTokens;
    if (outputTokens !== undefined) usage.outputTokens = outputTokens;
    if (cacheReadInputTokens !== undefined) usage.cacheReadInputTokens = cacheReadInputTokens;
    if (cacheCreationInputTokens !== undefined) usage.cacheCreationInputTokens = cacheCreationInputTokens;
    if (totalTokens !== undefined) usage.totalTokens = totalTokens;
    if (contextInputTokens !== undefined && contextInputTokens > 0) {
      usage.contextInputTokens = contextInputTokens;
    }

    if (Object.keys(usage).length === 0) {
      return undefined;
    }

    const current = this.session.providerMeta?.observeUsage;
    const previous = current && typeof current === "object" && !Array.isArray(current)
      ? current as Record<string, unknown>
      : {};
    return { ...previous, ...usage };
  }

  private updateSessionMetadataFromState(data: Fields): void {
    const details = recordValue(data.model);
    const model = stringField(data.model) ?? stringField(details?.id);
    if (model) {
      this.session.model = model;
    }

    if (typeof data.thinkingLevel === "string") {
      this.session.reasoningEffort = data.thinkingLevel === "off" ? "none" : data.thinkingLevel;
    }

    const sessionId = stringField(data.sessionId);
    const sessionFile = stringField(data.sessionFile);
    const pendingMessageCount = typeof data.pendingMessageCount === "number"
      ? data.pendingMessageCount
      : undefined;
    const isStreaming = typeof data.isStreaming === "boolean" ? data.isStreaming : undefined;
    const followUpMode = stringField(data.followUpMode);
    const sessionName = stringField(data.sessionName);
    this.updateSessionProviderMeta({
      observeRuntime: {
        source: "pi_rpc",
        ...(model ? { model } : {}),
        ...(typeof details?.provider === "string" ? { modelProvider: details.provider } : {}),
        ...(typeof data.thinkingLevel === "string" ? { effort: data.thinkingLevel } : {}),
      },
      ...(sessionId ? { externalSessionId: sessionId, threadId: sessionId } : {}),
      ...(sessionFile ? { threadPath: sessionFile } : {}),
      ...(pendingMessageCount !== undefined ? { pendingMessageCount } : {}),
      ...(isStreaming !== undefined ? { isStreaming } : {}),
      ...(followUpMode ? { followUpMode } : {}),
      ...(sessionName ? { sessionName } : {}),
    });
  }

  private updateSessionProviderMeta(meta: Record<string, unknown>): void {
    const current = this.session.providerMeta ?? {};
    const currentRuntime = current.observeRuntime && typeof current.observeRuntime === "object" && !Array.isArray(current.observeRuntime)
      ? current.observeRuntime as Record<string, unknown>
      : {};
    const nextRuntime = meta.observeRuntime && typeof meta.observeRuntime === "object" && !Array.isArray(meta.observeRuntime)
      ? meta.observeRuntime as Record<string, unknown>
      : undefined;
    this.session.providerMeta = {
      ...current,
      ...meta,
      ...(nextRuntime ? { observeRuntime: { ...currentRuntime, ...nextRuntime } } : {}),
    };
    this.emit("event", { event: "session:update", session: { ...this.session } });
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  protected override emitBlockEnd(turn: Turn, block: Block, status: BlockStatus): void {
    block.status = status;
    super.emitBlockEnd(turn, block, status);
  }

  private closeOpenBlocks(): void {
    if (!this.currentTurn) return;

    if (this.currentTextBlock) {
      this.emitBlockEnd(this.currentTurn, this.currentTextBlock, "completed");
      this.currentTextBlock = null;
    }

    if (this.currentReasoningBlock) {
      this.emitBlockEnd(this.currentTurn, this.currentReasoningBlock, "completed");
      this.currentReasoningBlock = null;
    }

    const openToolBlocks = new Set<Block>([
      ...this.toolBlockByIndex.values(),
      ...this.toolBlockByToolCallId.values(),
    ]);
    for (const block of openToolBlocks) {
      this.emitBlockEnd(this.currentTurn, block, "completed");
    }
    this.toolBlockByIndex.clear();
    this.toolBlockByToolCallId.clear();
    this.toolOutputByToolCallId.clear();
  }
}

// ---------------------------------------------------------------------------
// Factory export
// ---------------------------------------------------------------------------

export const createAdapter = (config: AdapterConfig) => new PiAdapter(config);

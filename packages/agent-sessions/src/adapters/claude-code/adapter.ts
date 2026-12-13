// Claude Code adapter — persistent process with bidirectional stream-json.
//
// Ownership boundary: Claude Code owns its own ecosystem. This adapter may read
// Claude-owned state to resolve or explain sessions, but it must not write
// `.claude` project files, agent definitions, team config, task lists, or MCP
// settings. Setup flows that intentionally install Scout into a Claude host live
// outside this adapter and must be explicit user actions.
//
// Spawns `claude --print --input-format stream-json --output-format stream-json`
// once on start(), keeps it alive, and sends turns by writing JSON messages to
// stdin.  Claude Code streams responses on stdout as newline-delimited JSON.
//
// Input format:
//   {"type":"user","message":{"role":"user","content":"..."},"session_id":"","parent_tool_use_id":null}
//
// Output events:
//   system (init, hooks)  → session metadata
//   assistant             → text/reasoning blocks and nested tool_use records
//   user                  → nested tool_result records
//   tool_use/tool_result  → legacy top-level action records
//   stream_event          → partial deltas
//   result                → turn complete
//   control_response      → acknowledges a control_request (interrupt)
//   error                 → error blocks

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { BaseAdapter } from "../../protocol/adapter.js";
import type { AdapterConfig } from "../../protocol/adapter.js";
import { createLiveNormalizerContext } from "../../protocol/live-normalizer-context.js";
import type {
  AgentSessionStreamEvent,
  Prompt,
  QuestionAnswer,
  Turn,
} from "../../protocol/primitives.js";
import { readClaudeAgentTeamTopology } from "./team-topology.js";
import {
  ClaudeCodeEventNormalizer,
  createClaudeCodeEventNormalizer,
} from "./normalizer.js";
import {
  spawnHarnessProcess,
  type HarnessProcess,
} from "../../runtime/process.js";
import { scoutUserSpawnEnvironment } from "../../scout-state-paths.js";
import { withClaudeCredential } from "../../claude-credential.js";

interface ClaudeResumeContext {
  cwd: string;
  resumeId: string;
  sessionPath: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const STDERR_TAIL_LINES = 20;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5_000;

interface PendingInterrupt {
  requestId: string;
  turnId: string;
  acked: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export class ClaudeCodeAdapter extends BaseAdapter {
  readonly type = "claude-code";

  private process: HarnessProcess | null = null;
  /** The last lines claude wrote to stderr, for an actionable exit error. */
  private stderrTail: string[] = [];
  private currentTurn: Turn | null = null;
  private claudeSessionId: string | null = null;

  // Resolvers waiting for the user's answer: blockId → resolve fn
  private pendingAnswers = new Map<string, (answer: string[]) => void>();
  private pendingInterrupt: PendingInterrupt | null = null;
  private pendingPrompts: Prompt[] = [];
  private flushPromptTimer: ReturnType<typeof setTimeout> | null = null;
  private seenResultUuids = new Set<string>();
  private handlingHarnessOutput = false;
  private shuttingDown = false;
  private sawHarnessActivityThisTurn = false;
  private recentUuidlessInterruptGraceUntil = 0;
  private interruptSequence = 1;
  private readonly interruptTimeoutMs: number;

  /** Pure normalizer shared with fixture replay (SCO-042). */
  private readonly normalizer: ClaudeCodeEventNormalizer;
  private sequence = 0;

  constructor(config: AdapterConfig) {
    const resumeContext = resolveClaudeResumeContext(config);
    const resolvedConfig: AdapterConfig = resumeContext
      ? {
          ...config,
          cwd: resumeContext.cwd,
          options: {
            ...config.options,
            resume: resumeContext.resumeId,
          },
        }
      : config;

    super(resolvedConfig);

    if (resumeContext) {
      this.session.providerMeta = {
        ...(this.session.providerMeta ?? {}),
        resumeSessionPath: resumeContext.sessionPath,
        resumeProjectCwd: resumeContext.cwd,
      };
    }

    const rawInterruptTimeout = resolvedConfig.options?.["interruptTimeoutMs"];
    this.interruptTimeoutMs = typeof rawInterruptTimeout === "number"
      && Number.isFinite(rawInterruptTimeout)
      && rawInterruptTimeout > 0
      ? rawInterruptTimeout
      : DEFAULT_INTERRUPT_TIMEOUT_MS;

    this.normalizer = createClaudeCodeEventNormalizer(
      createLiveNormalizerContext(this.session.id),
      {
        sessionName: this.session.name,
        cwd: this.session.cwd ?? this.config.cwd,
        model: this.session.model,
        providerMeta: this.session.providerMeta,
      },
    );
  }

  async start(): Promise<void> {
    const args = [
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--include-partial-messages",
      // Claude Code refuses stream-json output under --print without it.
      "--verbose",
    ];

    const model = this.config.options?.["model"] as string | undefined;
    if (model) {
      args.push("--model", model);
    }

    // Session settings Claude Code takes as flags. `tools: ""` turns tools off.
    const systemPrompt = this.config.options?.["systemPrompt"];
    if (typeof systemPrompt === "string" && systemPrompt.trim()) {
      args.push("--system-prompt", systemPrompt);
    }
    const effort = this.config.options?.["reasoningEffort"];
    if (typeof effort === "string" && effort.trim()) {
      args.push("--effort", effort.trim());
    }
    const tools = this.config.options?.["tools"];
    if (typeof tools === "string") {
      args.push("--tools", tools);
    }

    // Only the MCP servers this session names, never the user's own config.
    if (this.config.options?.["strictMcpConfig"] === true) {
      args.push("--strict-mcp-config");
    }
    // No skills or slash commands load into the session.
    if (this.config.options?.["slashCommands"] === false) {
      args.push("--disable-slash-commands");
    }

    // Resume an existing Claude Code session if specified. `forkSession`
    // branches off it so the resumed session itself is left unchanged.
    const resumeId = this.config.options?.["resume"] as string | undefined;
    if (resumeId) {
      args.push("--resume", resumeId);
      if (this.config.options?.["forkSession"] === true) {
        args.push("--fork-session");
      }
    }

    // `persistSession: false` writes no transcript, so single-prompt calls never
    // appear as sessions. `sessionId` instead names the transcript to write.
    if (this.config.options?.["persistSession"] === false) {
      args.push("--no-session-persistence");
    } else {
      const claudeSessionId = this.config.options?.["claudeSessionId"];
      if (!resumeId && typeof claudeSessionId === "string" && claudeSessionId.trim()) {
        args.push("--session-id", claudeSessionId.trim());
      }
    }

    const env = await withClaudeCredential({
      ...scoutUserSpawnEnvironment(process.env),
      ...this.config.env,
    });
    // The session may have been closed while the credential was read.
    if (this.session.status === "closed") return;
    const claudeExecutable = resolveClaudeExecutable(env);

    // Its own process group, so MCP servers and tools it starts end with it.
    const child = await spawnHarnessProcess(claudeExecutable, args, {
      cwd: this.config.cwd,
      env,
      ownedGroup: true,
    });
    this.process = child;
    this.stderrTail = [];

    this.readStdout();
    child.readStderrLines((line) => {
      if (!line.trim()) return;
      this.stderrTail.push(line);
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    });

    child.onError((error) => {
      if (this.process === child && this.session.status !== "closed") {
        this.failSession(error);
      }
    });
    child.onExit((code, signal) => {
      if (this.process !== child || this.session.status === "closed") {
        return;
      }
      this.clearPendingInterrupt();
      this.clearFlushPromptTimer();
      this.pendingPrompts = [];
      if (code !== 0) {
        const tail = this.stderrTail.join("\n").trim();
        this.failSession(new Error(
          `claude exited`
          + (code !== null ? ` with code ${code}` : "")
          + (signal ? ` (${signal})` : "")
          + (tail ? `: ${tail}` : ""),
        ));
      } else {
        this.emitNormalized(this.normalizer.ingest({
          source: "adapter_control",
          sequence: this.sequence++,
          event: "transport_closed",
        }));
        this.setStatus("closed");
      }
    });

    this.setStatus("active");
  }

  send(prompt: Prompt): void {
    if (this.shuttingDown || this.session.status === "closed" || this.session.status === "error" || !this.process?.stdin.writable) {
      this.emitAdapterError(new Error("Claude Code process not running"));
      return;
    }

    if (
      this.handlingHarnessOutput
      || this.pendingInterrupt !== null
      || this.normalizer.turnOpen
      || this.pendingPrompts.length > 0
    ) {
      this.pendingPrompts.push(prompt);
      if (!this.normalizer.turnOpen && this.pendingInterrupt === null) {
        this.scheduleFlushNextPendingPrompt();
      }
      return;
    }

    this.dispatchPrompt(prompt);
  }

  private dispatchPrompt(prompt: Prompt): void {
    if (this.shuttingDown || this.session.status === "closed" || this.session.status === "error" || !this.process?.stdin.writable) {
      this.emitAdapterError(new Error("Claude Code process not running"));
      return;
    }

    // Build the content — text or array with images/files. (stdin side effect)
    let content: string | Array<Record<string, unknown>> = prompt.text;

    if (prompt.images?.length || prompt.files?.length) {
      const parts: Array<Record<string, unknown>> = [];
      parts.push({ type: "text", text: prompt.text });

      if (prompt.images?.length) {
        for (const img of prompt.images) {
          parts.push({
            type: "image",
            source: { type: "base64", media_type: img.mimeType, data: img.data },
          });
        }
      }

      if (prompt.files?.length) {
        parts.push({ type: "text", text: `\n\nReferenced files: ${prompt.files.join(", ")}` });
      }

      content = parts;
    }

    const msg = JSON.stringify({
      type: "user",
      session_id: this.claudeSessionId ?? this.normalizer.getClaudeSessionId() ?? "",
      message: { role: "user", content },
      parent_tool_use_id: null,
    }) + "\n";

    // Write prompt to stdin BEFORE emitting turn:start so a reentrant
    // interrupt() inside a turn:start listener always follows the prompt.
    if (!this.writeStdin(msg)) {
      return;
    }

    this.sawHarnessActivityThisTurn = false;

    // Adapter shell opens the turn; the pure normalizer owns stream events.
    this.emitNormalized(this.normalizer.ingest({
      source: "adapter_control",
      sequence: this.sequence++,
      event: "prompt_accepted",
      payload: { text: prompt.text },
    }));
  }

  interrupt(): void {
    // Stop the turn through the stream-json control protocol. SIGINT ends a
    // headless Claude Code process, which closes the session with the turn.
    // Wait for Claude's result (bounded by interruptTimeoutMs) before ending
    // the turn so a rejected or ignored interrupt never lies, and a late
    // result can never collide with a subsequent turn.
    if (!this.normalizer.turnOpen || !this.currentTurn) {
      return;
    }
    if (this.pendingInterrupt !== null) {
      return;
    }
    if (!this.process?.stdin.writable) {
      this.failSession(new Error("Claude Code process stdin is not writable for interrupt"));
      return;
    }

    const requestId = `interrupt-${this.interruptSequence++}`;
    const turnId = this.currentTurn.id;
    const payload = JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "interrupt" },
    }) + "\n";

    if (!this.writeStdin(payload)) {
      return;
    }

    const timer = setTimeout(() => {
      if (this.pendingInterrupt?.requestId !== requestId) return;
      this.failSession(new Error(
        `Claude Code did not finish interrupt ${requestId} within ${this.interruptTimeoutMs}ms`,
      ));
    }, this.interruptTimeoutMs);

    this.pendingInterrupt = {
      requestId,
      turnId,
      acked: false,
      timer,
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearPendingInterrupt();
    this.clearFlushPromptTimer();
    this.pendingPrompts = [];
    this.pendingAnswers.clear();
    const child = this.process;
    this.process = null;
    if (this.normalizer.turnOpen) {
      this.emitNormalized(this.normalizer.ingest({
        source: "adapter_control",
        sequence: this.sequence++,
        event: "transport_closed",
      }));
    }
    if (child) {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      const exited = await waitForSubprocessExit(child, 1_000);
      if (!exited) {
        child.kill("SIGKILL");
        await waitForSubprocessExit(child, 250);
      }
      await child.stopOwnedGroup?.().catch(() => undefined);
    }
    this.setStatus("closed");
  }

  // ---------------------------------------------------------------------------
  // Persistent stdout reader
  // ---------------------------------------------------------------------------

  private readStdout(): void {
    this.process?.readStdoutLines(
      (line) => this.handleStdoutLine(line),
      // Wait for onExit before classifying an open turn. Stdout EOF can arrive
      // before the process exit code; only the exit status distinguishes a
      // clean transport close from a failed transport.
      () => undefined,
    );
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      this.handleHarnessPayload(JSON.parse(trimmed));
    } catch {
      // Ignore malformed harness output.
    }
  }

  /**
   * Decode harness stdout and feed the shared pure normalizer.
   * Filesystem topology and stdin writeback remain shell side effects.
   */
  private handleHarnessPayload(payload: unknown): void {
    if (this.shuttingDown || this.session.status === "error" || this.session.status === "closed") {
      return;
    }

    const prevHandling = this.handlingHarnessOutput;
    this.handlingHarnessOutput = true;
    try {
      this.processHarnessPayload(payload);
    } finally {
      this.handlingHarnessOutput = prevHandling;
    }
  }

  private processHarnessPayload(payload: unknown): void {
    const record = asRecord(payload);
    if (record?.type === "control_response") {
      this.handleControlResponse(record);
      return;
    }

    const hasExplicitResultError = (record: Record<string, unknown>): boolean =>
      (typeof record.result === "string" && record.result.trim().length > 0)
      || (Array.isArray(record.errors) && record.errors.some((entry) => typeof entry === "string" && entry.trim().length > 0));

    let resultUuid: string | null = null;
    if (record?.type === "result") {
      resultUuid = typeof record.uuid === "string" && record.uuid.trim() ? record.uuid.trim() : null;
      if (resultUuid) {
        if (this.seenResultUuids.has(resultUuid)) {
          return;
        }
        this.seenResultUuids.add(resultUuid);
        if (this.seenResultUuids.size > 64) {
          const oldest = this.seenResultUuids.values().next().value;
          if (oldest !== undefined) this.seenResultUuids.delete(oldest);
        }
      } else if (
        this.pendingInterrupt === null
        && !this.sawHarnessActivityThisTurn
        && this.recentUuidlessInterruptGraceUntil > Date.now()
        && record.subtype === "error_during_execution"
        && !hasExplicitResultError(record)
      ) {
        // Drop a delayed UUID-less duplicate of the just-interrupted turn's bare
        // error_during_execution before the next turn has emitted any harness output.
        return;
      }
    } else if (record && typeof record.type === "string" && record.type !== "system") {
      this.sawHarnessActivityThisTurn = true;
      this.recentUuidlessInterruptGraceUntil = 0;
    }

    if (
      record?.type === "result"
      && this.pendingInterrupt
      && this.normalizer.turnOpen
      && this.currentTurn?.id === this.pendingInterrupt.turnId
    ) {
      this.clearPendingInterrupt();
      const isInterruptTermination = record.subtype === "error_during_execution"
        && !hasExplicitResultError(record);
      if (isInterruptTermination) {
        if (!resultUuid) {
          this.recentUuidlessInterruptGraceUntil = Date.now() + 250;
        }
        this.emitNormalized(this.normalizer.ingest({
          source: "adapter_control",
          sequence: this.sequence++,
          event: "interrupt",
        }));
        this.pushObservedTopology();
        return;
      }
      // Genuine API/execution failure (with diagnostics) or turn that completed
      // cleanly before interrupt took effect: fall through to normalizer.
    }

    const events = this.normalizer.ingest({
      source: "harness",
      sequence: this.sequence++,
      payload,
    });
    this.emitNormalized(events);

    if (!record) return;

    // Keep shell claudeSessionId for topology file discovery.
    if (record.type === "system" && record.subtype === "init") {
      const sid = record.session_id ?? record.sessionId;
      if (typeof sid === "string" && sid.trim()) {
        this.claudeSessionId = sid;
      }
      this.pushObservedTopology();
    }

    if (record.type === "result") {
      this.pushObservedTopology();
    }

    // Shell owns stdin writeback for AskUserQuestion. Modern Claude Code nests
    // tool_use records in assistant.message.content; older builds emitted them
    // as top-level records.
    const toolUses: Record<string, unknown>[] = [];
    if (record.type === "tool_use") {
      toolUses.push(record);
    } else if (record.type === "assistant") {
      const content = asRecord(record.message)?.content ?? record.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          const toolUse = asRecord(part);
          if (toolUse?.type === "tool_use") toolUses.push(toolUse);
        }
      }
    }
    const questionStarts = events.filter(
      (event): event is Extract<AgentSessionStreamEvent, { event: "block:start" }> =>
        event.event === "block:start" && event.block.type === "question",
    );
    let questionIndex = 0;
    for (const toolUse of toolUses) {
      const toolName = typeof toolUse.tool_name === "string"
        ? toolUse.tool_name
        : typeof toolUse.name === "string"
          ? toolUse.name
          : "";
      if (toolName === "AskUserQuestion") {
        const toolCallId = typeof toolUse.tool_use_id === "string"
          ? toolUse.tool_use_id
          : typeof toolUse.id === "string"
            ? toolUse.id
            : "";
        const questionStart = questionStarts[questionIndex++];
        if (questionStart && toolCallId) {
          void this.awaitAndSendAnswer(questionStart.block.id, toolCallId);
        }
      }
    }
  }

  answerQuestion(answer: QuestionAnswer): void {
    const resolve = this.pendingAnswers.get(answer.blockId);
    if (!resolve) return;
    this.pendingAnswers.delete(answer.blockId);
    resolve(answer.answer);

    this.emitNormalized(this.normalizer.ingest({
      source: "adapter_control",
      sequence: this.sequence++,
      event: "question_answered",
      payload: {
        blockId: answer.blockId,
        answer: answer.answer,
      },
    }));
  }

  private async awaitAndSendAnswer(blockId: string, toolCallId: string): Promise<void> {
    const answer = await new Promise<string[]>((resolve) => {
      this.pendingAnswers.set(blockId, resolve);
    });

    if (!this.process?.stdin.writable) return;
    const response = JSON.stringify({
      type: "user",
      session_id: this.claudeSessionId ?? this.normalizer.getClaudeSessionId() ?? "",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: toolCallId,
          content: answer.join(", "),
          is_error: false,
        }],
      },
      parent_tool_use_id: null,
    });
    this.writeStdin(response + "\n");
  }

  private handleControlResponse(record: Record<string, unknown>): void {
    const response = asRecord(record.response);
    if (!response || !this.pendingInterrupt) return;
    if (response.request_id !== this.pendingInterrupt.requestId) return;

    if (response.subtype === "success") {
      this.pendingInterrupt.acked = true;
      return;
    }

    if (response.subtype === "error") {
      this.clearPendingInterrupt();
      const detail = typeof response.error === "string" && response.error.trim()
        ? response.error.trim()
        : "Claude Code rejected interrupt request";
      this.emitAdapterError(new Error(detail));
    }
  }

  private writeStdin(chunk: string): boolean {
    if (!this.process?.stdin.writable) {
      return false;
    }
    try {
      this.process.stdin.write(chunk);
      return true;
    } catch (error) {
      this.failSession(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  private clearPendingInterrupt(): PendingInterrupt | null {
    const pending = this.pendingInterrupt;
    if (!pending) return null;
    clearTimeout(pending.timer);
    this.pendingInterrupt = null;
    return pending;
  }

  private clearFlushPromptTimer(): void {
    if (this.flushPromptTimer !== null) {
      clearTimeout(this.flushPromptTimer);
      this.flushPromptTimer = null;
    }
  }

  private scheduleFlushNextPendingPrompt(): void {
    if (this.flushPromptTimer !== null || this.pendingPrompts.length === 0) return;
    if (this.session.status !== "active") {
      this.pendingPrompts = [];
      return;
    }
    this.flushPromptTimer = setTimeout(() => {
      this.flushPromptTimer = null;
      this.flushNextPendingPrompt();
    }, 0);
  }

  private flushNextPendingPrompt(): void {
    if (this.pendingInterrupt !== null || this.normalizer.turnOpen) return;
    if (this.shuttingDown || this.session.status !== "active") {
      this.pendingPrompts = [];
      return;
    }
    if (!this.process?.stdin.writable) {
      if (this.pendingPrompts.length > 0) {
        this.failSession(new Error("Claude Code process stdin became unwritable before queued prompt could be sent"));
      }
      return;
    }
    const next = this.pendingPrompts.shift();
    if (next) {
      this.dispatchPrompt(next);
    }
  }

  private emitAdapterError(error: Error): void {
    this.emit("error", error);
  }

  private pushObservedTopology(): void {
    const homeDir = typeof this.config.env?.HOME === "string" && this.config.env.HOME.trim()
      ? this.config.env.HOME
      : process.env.HOME;
    const topology = readClaudeAgentTeamTopology({
      homeDir,
      cwd: this.session.cwd ?? this.config.cwd,
      claudeSessionId: this.claudeSessionId ?? this.normalizer.getClaudeSessionId(),
    });
    this.emitNormalized(this.normalizer.ingest({
      source: "adapter_control",
      sequence: this.sequence++,
      event: "topology_observed",
      payload: topology ?? null,
    }));
  }

  private emitNormalized(events: readonly AgentSessionStreamEvent[]): void {
    let endedTurn = false;
    for (const event of events) {
      if (event.event === "session:update") {
        this.session.name = event.session.name;
        if (this.session.status !== "error" && this.session.status !== "closed") {
          this.session.status = event.session.status;
        }
        this.session.cwd = event.session.cwd;
        this.session.model = event.session.model;
        this.session.providerMeta = event.session.providerMeta;
      }
      if (event.event === "turn:start") {
        this.currentTurn = event.turn;
      }
      if (event.event === "turn:end") {
        this.clearPendingInterrupt();
        this.currentTurn = null;
        this.pendingAnswers.clear();
        endedTurn = true;
      }
      this.emit("event", event);
    }
    if (endedTurn && this.session.status === "active" && this.pendingPrompts.length > 0) {
      this.scheduleFlushNextPendingPrompt();
    }
  }

  private failSession(error: Error): void {
    if (this.session.status === "error" || this.session.status === "closed") {
      return;
    }
    this.clearPendingInterrupt();
    this.clearFlushPromptTimer();
    this.pendingPrompts = [];
    this.pendingAnswers.clear();
    const child = this.process;
    this.process = null;
    if (child) {
      if (!child.killed) child.kill("SIGINT");
      void child.stopOwnedGroup?.().catch(() => undefined);
    }
    this.emitNormalized(this.normalizer.ingest({
      source: "adapter_control",
      sequence: this.sequence++,
      event: "transport_error",
      payload: { message: error.message },
    }));
    this.emitAdapterError(error);
    this.setStatus("error");
  }
}


// ---------------------------------------------------------------------------
// Factory export
// ---------------------------------------------------------------------------

export const createAdapter = (config: AdapterConfig) => new ClaudeCodeAdapter(config);

async function waitForSubprocessExit(child: HarnessProcess, timeoutMs: number): Promise<boolean> {
  return await child.waitForExit(timeoutMs);
}

function resolveClaudeResumeContext(config: AdapterConfig): ClaudeResumeContext | null {
  const rawResumeId = config.options?.["resume"];
  const resumeId = typeof rawResumeId === "string" ? rawResumeId.trim().replace(/\.jsonl$/u, "") : "";
  if (!resumeId) {
    return null;
  }

  const projectsRoot = join(homedir(), ".claude", "projects");
  if (!existsSync(projectsRoot)) {
    return null;
  }

  let projectSlugs: string[];
  try {
    projectSlugs = readdirSync(projectsRoot);
  } catch {
    return null;
  }

  for (const slug of projectSlugs) {
    const sessionPath = join(projectsRoot, slug, `${resumeId}.jsonl`);
    if (!existsSync(sessionPath)) {
      continue;
    }

    const cwd = decodeClaudeProjectsSlug(slug);
    if (!cwd) {
      continue;
    }

    try {
      if (!statSync(cwd).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    return {
      cwd,
      resumeId,
      sessionPath,
    };
  }

  return null;
}

function decodeClaudeProjectsSlug(slug: string): string | null {
  if (!slug.startsWith("-")) {
    return null;
  }

  const tail = slug.slice(1);
  if (!tail) {
    return null;
  }

  return `/${tail.replace(/-/g, "/")}`;
}

/** An explicit override first, as the runtime resolves it, then `claude` on PATH. */
function resolveClaudeExecutable(env: Record<string, string | undefined>): string {
  for (const key of ["OPENSCOUT_CLAUDE_BIN", "SCOUT_CLAUDE_BIN", "CLAUDE_BIN"]) {
    const explicit = env[key]?.trim();
    if (explicit) return resolveExecutableFromPath(explicit, env);
  }
  return resolveExecutableFromPath("claude", env);
}

function resolveExecutableFromPath(command: string, env: Record<string, string | undefined>): string {
  if (command.includes("/")) {
    return command;
  }

  const pathValue = env.PATH ?? process.env.PATH ?? "";
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, command);
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Keep searching.
    }
  }

  return command;
}

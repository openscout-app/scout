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
  /**
   * An interrupt reached the current child. Claude's results do not name their
   * turn, so a late one for the stopped turn reads like the next turn's own,
   * and every result after it is one turn off. This child gets no more prompts.
   */
  private childWasInterrupted = false;
  /** Settles once the child that takes over after an interrupt runs or fails. */
  private replacement: Promise<void> | null = null;
  /** The open turn's prompt while it waits for the replacement child. */
  private heldPrompt: string | null = null;
  /** The conversation the current child has yet to show it resumed after a stop. */
  private resuming: string | null = null;
  private resumeWasNamed = false;
  private flushPromptTimer: ReturnType<typeof setTimeout> | null = null;
  private seenResultUuids = new Set<string>();
  private handlingHarnessOutput = false;
  private shuttingDown = false;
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
    if (await this.launch()) this.setStatus("active");
  }

  /** Start a child, to continue `nativeId` or as the session options say. */
  private async launch(nativeId?: string): Promise<boolean> {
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
    const resumeId = nativeId ?? this.config.options?.["resume"] as string | undefined;
    if (resumeId) {
      args.push("--resume", resumeId);
      // A replacement child continues the fork; it does not branch again.
      if (!nativeId && this.config.options?.["forkSession"] === true) {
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
    if (this.hasEnded()) return false;
    const claudeExecutable = resolveClaudeExecutable(env);

    // Its own process group, so MCP servers and tools it starts end with it.
    const child = await spawnHarnessProcess(claudeExecutable, args, {
      cwd: this.config.cwd,
      env,
      ownedGroup: true,
    });
    if (this.hasEnded()) {
      await stopChild(child);
      return false;
    }
    this.process = child;
    this.childWasInterrupted = false;
    this.resuming = nativeId ?? null;
    this.resumeWasNamed = false;
    this.stderrTail = [];

    this.readStdout(child);
    child.readStderrLines((line) => {
      if (this.process !== child || !line.trim()) return;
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
      if (code !== 0) {
        const tail = this.stderrTail.join("\n").trim();
        this.failSession(new Error(
          `claude exited`
          + (code !== null ? ` with code ${code}` : "")
          + (signal ? ` (${signal})` : "")
          + (tail ? `: ${tail}` : "")
          + (this.resuming ? `. It was resuming conversation ${this.resuming} after a stopped turn. Start a new session.` : ""),
        ));
      } else {
        const unread = this.pendingPrompts.splice(0);
        this.emitNormalized(this.normalizer.ingest({
          source: "adapter_control",
          sequence: this.sequence++,
          event: "transport_closed",
        }));
        for (const prompt of unread) this.refusePrompt(prompt, "Claude Code exited before it read this prompt.");
        this.setStatus("closed");
      }
    });

    return true;
  }

  private hasEnded(): boolean {
    return this.shuttingDown || this.session.status === "closed" || this.session.status === "error";
  }

  private canTakePrompt(): boolean {
    return !this.hasEnded() && (this.replacement !== null || this.process?.stdin.writable === true);
  }

  send(prompt: Prompt): void {
    if (!this.canTakePrompt()) {
      this.emitAdapterError(new Error("Claude Code process not running"));
      return;
    }

    if (
      this.handlingHarnessOutput
      || this.pendingInterrupt !== null
      || this.flushPromptTimer !== null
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
    if (!this.canTakePrompt()) {
      this.emitAdapterError(new Error("Claude Code process not running"));
      return;
    }

    if (this.childWasInterrupted && this.process) {
      const nativeId = this.conversationToResume();
      if (!nativeId) {
        // Sends from this turn's listeners wait their turn, as after any stop.
        this.scheduleFlushNextPendingPrompt();
        this.refusePrompt(prompt, this.config.options?.["persistSession"] === false
          ? "Claude did not get this prompt. An earlier turn was stopped, and this conversation is not saved, so no new process can continue it safely. Start a new session."
          : "Claude did not get this prompt. An earlier turn was stopped before Claude named the conversation, so no new process can continue it safely. Start a new session.");
        return;
      }
      this.replacement = this.replaceChild(this.process, nativeId);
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
    // While a replacement child starts, the turn opens and its prompt waits, so
    // it can be stopped or failed like any other turn meanwhile.
    if (this.replacement) {
      this.heldPrompt = msg;
    } else if (!this.writeStdin(msg)) {
      return;
    }

    // Adapter shell opens the turn; the pure normalizer owns stream events.
    this.emitNormalized(this.normalizer.ingest({
      source: "adapter_control",
      sequence: this.sequence++,
      event: "prompt_accepted",
      payload: { text: prompt.text },
    }));
  }

  /**
   * The conversation a new child can continue: the one Claude reported, else
   * the one it was launched to write. A fork's ID is only known once reported.
   */
  private conversationToResume(): string | null {
    const options = this.config.options;
    if (options?.["persistSession"] === false) return null;
    const observed = this.claudeSessionId ?? this.normalizer.getClaudeSessionId();
    if (observed) return observed;
    const launched = options?.["resume"]
      ? options["forkSession"] === true ? null : options["resume"]
      : options?.["claudeSessionId"];
    return typeof launched === "string" && launched.trim() ? launched.trim() : null;
  }

  /** Give a prompt Claude will never read a failed turn of its own. */
  private refusePrompt(prompt: Prompt, reason: string): void {
    this.emitNormalized([
      ...this.normalizer.ingest({
        source: "adapter_control",
        sequence: this.sequence++,
        event: "prompt_accepted",
        payload: { text: prompt.text },
      }),
      ...this.normalizer.ingest({
        source: "adapter_control",
        sequence: this.sequence++,
        event: "transport_error",
        payload: { message: reason },
      }),
    ]);
  }

  /**
   * Continue the conversation in a new child. Only `this.process` is read, so
   * the old child's remaining output cannot reach the next turn, and every
   * error the new child reports is that turn's own. The old child exits first:
   * two must not write one transcript. `checkResume` watches what it opens.
   */
  private async replaceChild(interrupted: HarnessProcess, nativeId: string): Promise<void> {
    this.process = null;
    try {
      await stopChild(interrupted);
      if (!this.hasEnded()) await this.launch(nativeId);
    } catch (error) {
      this.failSession(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.replacement = null;
    }
    const prompt = this.heldPrompt;
    this.heldPrompt = null;
    if (prompt !== null && !this.writeStdin(prompt)) {
      this.failSession(new Error("Claude Code exited before it could read the prompt"));
    }
  }

  /**
   * Whether the replacement child may go on. Another conversation's ID or a
   * missing conversation ends the session. The first turn to finish after Claude
   * names the conversation settles it. Without a name the child stays on watch.
   */
  private checkResume(record: Record<string, unknown>, nativeId: string): boolean {
    const reason = resumeFailure(record, nativeId);
    if (reason) {
      const failure = `An earlier turn was stopped, and ${reason}.`;
      const wasSent = this.normalizer.turnOpen && this.heldPrompt === null;
      this.failSession(new Error(wasSent
        ? `${failure} This prompt was sent to the new Claude process, which may have acted on it without that context. Ignore any answer to it, and check before sending it again. Start a new session.`
        : `${failure} Start a new session.`), `Claude did not get this prompt. ${failure} Start a new session.`);
      return false;
    }
    if (namedConversation(record)) this.resumeWasNamed = true;
    if ((record.type === "result" || record.type === "error") && this.resumeWasNamed) this.resuming = null;
    return true;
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
    if (this.replacement !== null) {
      if (this.heldPrompt === null) return;
      // Claude never read this prompt, so there is no result to wait for. End
      // the turn after the caller returns: it may be a turn:start listener.
      this.heldPrompt = null;
      this.scheduleFlushNextPendingPrompt();
      queueMicrotask(() => this.emitNormalized(this.normalizer.ingest({
        source: "adapter_control",
        sequence: this.sequence++,
        event: "interrupt",
      })));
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
    this.heldPrompt = null;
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
    await this.replacement;
    if (child) await stopChild(child);
    this.setStatus("closed");
  }

  // ---------------------------------------------------------------------------
  // Persistent stdout reader
  // ---------------------------------------------------------------------------

  private readStdout(child: HarnessProcess): void {
    child.readStdoutLines(
      (line) => {
        if (this.process === child) this.handleStdoutLine(line);
      },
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
    if (this.hasEnded()) {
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
    if (record && this.resuming && !this.checkResume(record, this.resuming)) return;

    const hasExplicitResultError = (record: Record<string, unknown>): boolean =>
      (typeof record.result === "string" && record.result.trim().length > 0)
      || (Array.isArray(record.errors) && record.errors.some((entry) => typeof entry === "string" && entry.trim().length > 0));

    if (record?.type === "result") {
      const resultUuid = typeof record.uuid === "string" && record.uuid.trim() ? record.uuid.trim() : null;
      if (resultUuid) {
        if (this.seenResultUuids.has(resultUuid)) {
          return;
        }
        this.seenResultUuids.add(resultUuid);
        if (this.seenResultUuids.size > 64) {
          const oldest = this.seenResultUuids.values().next().value;
          if (oldest !== undefined) this.seenResultUuids.delete(oldest);
        }
      }
      // A turn stopped before init still names its conversation here.
      if (!this.claudeSessionId && typeof record.session_id === "string" && record.session_id.trim()) {
        this.claudeSessionId = record.session_id.trim();
      }
    }

    if (
      record?.type === "result"
      && this.pendingInterrupt
      && this.normalizer.turnOpen
      && this.currentTurn?.id === this.pendingInterrupt.turnId
    ) {
      this.clearPendingInterrupt();
      this.childWasInterrupted = true;
      const isInterruptTermination = record.subtype === "error_during_execution"
        && !hasExplicitResultError(record);
      if (isInterruptTermination) {
        // A turn:end waiter may send between stdout chunks. Keep that prompt
        // behind the same deferred flush as an already queued one so a trailing
        // untagged result in this burst still belongs to the stopped turn.
        this.scheduleFlushNextPendingPrompt();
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
    if (this.flushPromptTimer !== null) return;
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
    if (!this.canTakePrompt()) {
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
        if (this.clearPendingInterrupt()) this.childWasInterrupted = true;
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

  private failSession(error: Error, unreadReason = error.message): void {
    if (this.session.status === "error" || this.session.status === "closed") {
      return;
    }
    this.clearPendingInterrupt();
    this.clearFlushPromptTimer();
    const unread = this.pendingPrompts.splice(0);
    this.heldPrompt = null;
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
    for (const prompt of unread) this.refusePrompt(prompt, unreadReason);
    this.emitAdapterError(error);
    this.setStatus("error");
  }
}


// ---------------------------------------------------------------------------
// Factory export
// ---------------------------------------------------------------------------

export const createAdapter = (config: AdapterConfig) => new ClaudeCodeAdapter(config);

/**
 * Why a record from a child launched to resume `nativeId` shows that it did not.
 * Claude resumes under the same ID, so another one names another conversation.
 * The runtime's direct stream-json launcher applies the same rule.
 */
function resumeFailure(record: Record<string, unknown>, nativeId: string): string | null {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const errors = Array.isArray(record.errors) ? record.errors.map(text) : [];
  const failed = record.type === "error"
    || (record.type === "result" && (record.is_error === true || record.subtype === "error_during_execution" || errors.length > 0));
  const reported = failed
    ? [...errors, text(record.result), text(asRecord(record.error)?.message), text(record.message)].filter(Boolean).join("; ")
    : "";
  if (reported.toLowerCase().includes("no conversation found with session id")) {
    return `conversation ${nativeId} cannot be resumed: Claude no longer has it`;
  }
  const named = namedConversation(record);
  if (!named || named === nativeId) return null;
  return `conversation ${nativeId} cannot be resumed: Claude opened conversation ${named} instead${reported ? ` and reported "${reported}"` : ""}`;
}

/** The conversation a record belongs to. Other system records can precede the resume. */
function namedConversation(record: Record<string, unknown>): string | null {
  if (record.type === "system" && record.subtype !== "init") return null;
  const id = record.session_id ?? record.sessionId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

async function stopChild(child: HarnessProcess): Promise<void> {
  if (!child.killed) child.kill("SIGTERM");
  if (!await child.waitForExit(1_000)) {
    child.kill("SIGKILL");
    await child.waitForExit(250);
  }
  await child.stopOwnedGroup?.().catch(() => undefined);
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

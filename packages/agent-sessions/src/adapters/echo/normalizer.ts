// Pure Echo normalizer for SCO-042 conformance self-tests.
// No process, filesystem, network, or environment access.

import { recordValue } from "../../protocol/normalizer.js";
import type {
  Action,
  AgentSessionStreamEvent,
  Block,
  Turn,
} from "../../protocol/primitives.js";
import type {
  AdapterReplayRecord,
  HarnessEventNormalizer,
  HarnessEventNormalizerContext,
} from "../../protocol/normalizer.js";
import {
  MAX_ACTION_OUTPUT_EVENT_UTF8_BYTES,
  MAX_DIAGNOSTIC_UTF8_BYTES,
  MAX_SESSION_EVENT_UTF8_BYTES,
  snapshotNormalizedValue,
  splitTextForSessionEvents,
  truncateUtf8,
} from "../../protocol/normalizer.js";

const ACTION_OUTPUT_EVENT_METADATA_RESERVE_UTF8_BYTES = 512;

export type EchoNormalizerOptions = {
  sessionName?: string;
  requireApproval?: boolean;
};

type EchoHarnessPayload =
  | { type: "prompt"; text: string; requireApproval?: boolean }
  | { type: "approval_decision"; decision: "approve" | "deny"; blockId?: string }
  | { type: "interrupt" };

function parsePayload(value: unknown): EchoHarnessPayload | undefined {
  const raw = recordValue(value);
  if (!raw) return;
  switch (raw.type) {
    case "prompt":
      return {
        type: raw.type,
        text: typeof raw.text === "string" ? raw.text : "",
        requireApproval: typeof raw.requireApproval === "boolean" ? raw.requireApproval : undefined,
      };
    case "approval_decision":
      if (raw.decision !== "approve" && raw.decision !== "deny") return;
      return { type: raw.type, decision: raw.decision, blockId: typeof raw.blockId === "string" ? raw.blockId : undefined };
    case "interrupt":
      return { type: raw.type };
  }
}

function assertNever(value: never): never {
  throw new Error("Unexpected Echo payload: " + String(value));
}

/**
 * Deterministic Echo normalizer. Records drive the turn lifecycle without timers.
 * Live EchoAdapter still owns delays and async approval waits; it feeds the same
 * record shapes into this normalizer.
 */
export class EchoEventNormalizer implements HarnessEventNormalizer {
  private readonly context: HarnessEventNormalizerContext;
  private pending: { turnId: string; actionId: string } | null = null;
  private requireApproval: boolean;

  constructor(context: HarnessEventNormalizerContext, options: EchoNormalizerOptions = {}) {
    this.context = context;
    this.requireApproval = options.requireApproval === true;
  }

  get turnOpen(): boolean {
    return this.pending !== null;
  }

  ingest(record: AdapterReplayRecord): readonly AgentSessionStreamEvent[] {
    const input = record.source === "adapter_control"
      ? record.event === "interrupt" ? { type: "interrupt" as const }
        : record.event === "prompt_accepted" ? { type: "prompt" as const, text: recordValue(record.payload)?.text }
        : undefined
      : record.payload;
    const event = parsePayload(input);
    if (!event) return [];
    switch (event.type) {
      case "prompt":
        this.requireApproval = event.requireApproval ?? this.requireApproval;
        return this.runCompletedTurn(event.text);
      case "approval_decision":
        return this.handleApproval(event.decision, event.blockId);
      case "interrupt":
        return this.pending ? this.endTurn(this.pending.turnId, "stopped") : [];
      default:
        return assertNever(event);
    }
  }

  finishReplay(): readonly AgentSessionStreamEvent[] {
    // Do not invent a successful turn:end on EOF.
    return [];
  }

  private runCompletedTurn(text: string): readonly AgentSessionStreamEvent[] {
    const events: AgentSessionStreamEvent[] = [];
    const turnId = this.context.nextId("turn");
    const sessionId = this.context.sessionId;
    let blockIndex = 0;

    const turn: Turn = {
      id: turnId,
      sessionId,
      status: "started",
      startedAt: this.context.now(),
      blocks: [],
    };
    events.push({ event: "turn:start", sessionId, turn });

    // Reasoning
    const reasoningId = this.context.nextId("block");
    const reasoningText = `Thinking about: ${text}`;
    events.push(this.blockStart(sessionId, turnId, {
      id: reasoningId,
      turnId,
      type: "reasoning",
      text: "",
      status: "streaming",
      index: blockIndex++,
    }));
    events.push(...splitTextForSessionEvents(reasoningText, (chunk) => ({
      event: "block:delta" as const,
      sessionId,
      turnId,
      blockId: reasoningId,
      text: chunk,
    })));
    events.push(this.blockEnd(sessionId, turnId, reasoningId, "completed"));

    // Text
    const textId = this.context.nextId("block");
    const echoText = `Echo: ${text}`;
    events.push(this.blockStart(sessionId, turnId, {
      id: textId,
      turnId,
      type: "text",
      text: "",
      status: "streaming",
      index: blockIndex++,
    }));
    events.push(...splitTextForSessionEvents(echoText, (chunk) => ({
      event: "block:delta" as const,
      sessionId,
      turnId,
      blockId: textId,
      text: chunk,
    })));
    events.push(this.blockEnd(sessionId, turnId, textId, "completed"));

    // Action
    const actionId = this.context.nextId("block");
    const toolCallId = this.context.nextId("event");
    const initialStatus = this.requireApproval ? "awaiting_approval" as const : "running" as const;
    const approvalDescription = truncateUtf8(
      `Run echo tool with: ${text}`,
      MAX_DIAGNOSTIC_UTF8_BYTES,
    );
    const action: Action = {
      kind: "tool_call",
      toolName: "echo",
      toolCallId,
      status: initialStatus,
      output: "",
      ...(approvalDescription.omittedBytes > 0
        ? {
            truncation: {
              omittedBytes: approvalDescription.omittedBytes,
              maxRetainedBytes: MAX_DIAGNOSTIC_UTF8_BYTES,
              sourceRef: `prompt:${turnId}`,
            },
          }
        : {}),
      ...(this.requireApproval
        ? {
            approval: {
              version: 1,
              description: approvalDescription.text,
              risk: "low" as const,
            },
          }
        : {}),
    };

    events.push(this.blockStart(sessionId, turnId, {
      id: actionId,
      turnId,
      type: "action",
      status: "streaming",
      index: blockIndex++,
      action,
    }));

    if (this.requireApproval) {
      events.push({
        event: "block:action:approval",
        sessionId,
        turnId,
        blockId: actionId,
        approval: {
          version: 1,
          description: approvalDescription.text,
          risk: "low",
        },
      });
      this.pending = { turnId, actionId };
      // Leave turn open for a later approval_decision record.
      return events;
    }

    const boundedOutput = truncateUtf8(text, MAX_ACTION_OUTPUT_EVENT_UTF8_BYTES);
    const outputEvents = splitTextForSessionEvents<
      Extract<AgentSessionStreamEvent, { event: "block:action:output" }>
    >(boundedOutput.text, (chunk) => ({
      event: "block:action:output",
      sessionId,
      turnId,
      blockId: actionId,
      output: chunk,
    }), MAX_SESSION_EVENT_UTF8_BYTES - ACTION_OUTPUT_EVENT_METADATA_RESERVE_UTF8_BYTES);
    if (boundedOutput.omittedBytes > 0) {
      const last = outputEvents.at(-1);
      if (last) {
        last.truncation = {
          omittedBytes: boundedOutput.omittedBytes,
          maxRetainedBytes: MAX_ACTION_OUTPUT_EVENT_UTF8_BYTES,
          sourceRef: `block:${actionId}`,
        };
      }
    }
    events.push(...outputEvents);
    events.push({
      event: "block:action:status",
      sessionId,
      turnId,
      blockId: actionId,
      status: "completed",
    });
    events.push(this.blockEnd(sessionId, turnId, actionId, "completed"));
    events.push(...this.endTurn(turnId, "completed"));
    return events;
  }

  private handleApproval(
    decision: "approve" | "deny",
    blockId?: string,
  ): readonly AgentSessionStreamEvent[] {
    const turnId = this.pending?.turnId;
    const actionId = blockId ?? this.pending?.actionId;
    if (!turnId || !actionId) {
      return [];
    }

    const sessionId = this.context.sessionId;
    const events: AgentSessionStreamEvent[] = [];

    if (decision === "deny") {
      events.push({
        event: "block:action:status",
        sessionId,
        turnId,
        blockId: actionId,
        status: "failed",
      });
      events.push(this.blockEnd(sessionId, turnId, actionId, "failed"));
      events.push(...this.endTurn(turnId, "completed"));
      return events;
    }

    events.push({
      event: "block:action:status",
      sessionId,
      turnId,
      blockId: actionId,
      status: "running",
    });
    events.push({
      event: "block:action:output",
      sessionId,
      turnId,
      blockId: actionId,
      output: "",
    });
    events.push({
      event: "block:action:status",
      sessionId,
      turnId,
      blockId: actionId,
      status: "completed",
    });
    events.push(this.blockEnd(sessionId, turnId, actionId, "completed"));
    events.push(...this.endTurn(turnId, "completed"));
    return events;
  }

  private endTurn(
    turnId: string,
    status: "completed" | "stopped" | "failed",
  ): AgentSessionStreamEvent[] {
    this.pending = null;
    return [{
      event: "turn:end",
      sessionId: this.context.sessionId,
      turnId,
      status,
    }];
  }

  private blockStart(
    sessionId: string,
    turnId: string,
    block: Block,
  ): AgentSessionStreamEvent {
    return {
      event: "block:start",
      sessionId,
      turnId,
      block: snapshotNormalizedValue(block),
    };
  }

  private blockEnd(
    sessionId: string,
    turnId: string,
    blockId: string,
    status: "completed" | "failed",
  ): AgentSessionStreamEvent {
    return { event: "block:end", sessionId, turnId, blockId, status };
  }
}

export function createEchoEventNormalizer(
  context: HarnessEventNormalizerContext,
  options?: EchoNormalizerOptions,
): EchoEventNormalizer {
  return new EchoEventNormalizer(context, options);
}

// State tracker — accumulates session state from streaming session events.
//
// The embedding runtime feeds every AgentSessionStreamEvent into the tracker.  At any
// point, a client can request a full snapshot (all turns + accumulated block
// content) to recover state after reconnect.  This is the "pull" complement
// to the "push" event stream.
//
// In-memory only — no persistence, no external dependencies.

import type {
  ActionBlock,
  Block,
  AgentSessionStreamEvent,
  QuestionBlock,
  Session,
  TextBlock,
  ReasoningBlock,
  UserMessage,
} from "./protocol/index.js";
import {
  MAX_RETAINED_ACTION_OUTPUT_UTF8_BYTES,
  snapshotNormalizedValue,
  truncateUtf8,
} from "./protocol/normalizer.js";

// ---------------------------------------------------------------------------
// State shapes
// ---------------------------------------------------------------------------

export interface SessionState {
  session: Session;
  turns: TurnState[];
  currentTurnId?: string;
  /** Observed human messages (from transcript replay or owned adapters). */
  messages?: UserMessage[];
}

export interface TurnState {
  id: string;
  status: "streaming" | "completed" | "interrupted" | "error";
  blocks: BlockState[];
  startedAt: number;
  endedAt?: number;
}

export interface BlockState {
  block: Block;
  status: "streaming" | "completed";
}

export interface SessionSummary {
  sessionId: string;
  name: string;
  adapterType: string;
  status: string;
  turnCount: number;
  currentTurnStatus?: string;
  startedAt: number;
  lastActivityAt: number;
}

function normalizeTrackedTimestamp(value: number | string | Date | undefined | null): number | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return null;
    }
    return value < 1e12 ? value * 1000 : value;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }

    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }

  return null;
}

export interface UpsertUserMessageResult {
  messages: UserMessage[];
  merged: UserMessage;
  replacedIds: string[];
}

/**
 * Upsert one observed `UserMessage` by `id` and/or matching `clientMessageId`,
 * coalescing provisional echo and canonical rows when both match, and
 * preserving previously observed correlation fields (`clientMessageId`,
 * `turnId`, `prompt`) when a later observation omits them.
 */
export function upsertUserMessage(
  messages: readonly UserMessage[],
  incoming: UserMessage,
): UpsertUserMessageResult {
  const cloned = snapshotNormalizedValue(incoming);
  const idIndex = messages.findIndex((existing) => existing.id === cloned.id);
  const clientIndex = cloned.clientMessageId
    ? messages.findIndex((existing) => existing.clientMessageId === cloned.clientMessageId)
    : -1;

  if (idIndex < 0 && clientIndex < 0) {
    return {
      messages: [...messages, cloned],
      merged: cloned,
      replacedIds: [],
    };
  }

  // Coalesce both rows when an echo row (matched by clientMessageId) and a
  // canonical transcript row (matched by id) already coexist.
  if (idIndex >= 0 && clientIndex >= 0 && idIndex !== clientIndex) {
    const idRow = messages[idIndex]!;
    const clientRow = messages[clientIndex]!;
    const clientMessageId = cloned.clientMessageId ?? idRow.clientMessageId ?? clientRow.clientMessageId;
    const prompt = cloned.prompt ?? idRow.prompt ?? clientRow.prompt;
    const merged: UserMessage = {
      ...clientRow,
      ...idRow,
      ...cloned,
      id: idRow.id,
      turnId: cloned.turnId ?? idRow.turnId ?? clientRow.turnId,
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
    };
    const next: UserMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (i === clientIndex) continue;
      next.push(i === idIndex ? merged : messages[i]!);
    }
    return {
      messages: next,
      merged,
      replacedIds: [clientRow.id],
    };
  }

  const targetIndex = idIndex >= 0 ? idIndex : clientIndex;
  const existing = messages[targetIndex]!;
  const clientMessageId = cloned.clientMessageId ?? existing.clientMessageId;
  const prompt = cloned.prompt ?? existing.prompt;
  const merged: UserMessage = {
    ...existing,
    ...cloned,
    turnId: cloned.turnId ?? existing.turnId,
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
  const next = [...messages];
  next[targetIndex] = merged;
  return {
    messages: next,
    merged,
    replacedIds: existing.id !== merged.id ? [existing.id] : [],
  };
}

/** Shallow-safe deep copy of a `SessionState` suitable for pure reducers. */
export function cloneSessionState(state: SessionState): SessionState {
  return {
    session: snapshotNormalizedValue(state.session),
    turns: state.turns.map((turn) => ({
      ...turn,
      blocks: turn.blocks.map((blockState) => ({
        status: blockState.status,
        block: snapshotNormalizedValue(blockState.block),
      })),
    })),
    ...(state.currentTurnId !== undefined ? { currentTurnId: state.currentTurnId } : {}),
    messages: (state.messages ?? []).map((message) => snapshotNormalizedValue(message)),
  };
}

function findTurnInState(state: SessionState, turnId: string): TurnState | undefined {
  return state.turns.find((t) => t.id === turnId);
}

function findBlockInState(
  state: SessionState,
  turnId: string,
  blockId: string,
): BlockState | undefined {
  const turn = findTurnInState(state, turnId);
  if (!turn) return undefined;
  return turn.blocks.find((b) => b.block.id === blockId);
}

/**
 * Apply one `AgentSessionStreamEvent` to `state` in place.
 *
 * Upserts turns, blocks, and user messages by id so replaying an overlapping
 * journal range after a reconnect is idempotent.
 */
export function applySessionStreamEvent(
  state: SessionState,
  event: AgentSessionStreamEvent,
  capturedAt?: number | string | Date,
): void {
  switch (event.event) {
    case "session:update":
      state.session = snapshotNormalizedValue(event.session);
      break;

    case "session:closed":
      state.session = { ...state.session, status: "closed" };
      break;

    case "user:message": {
      if (event.sessionId !== state.session.id || event.message.sessionId !== state.session.id) {
        return;
      }
      const { messages } = upsertUserMessage(state.messages ?? [], event.message);
      state.messages = messages;
      break;
    }

    case "turn:start": {
      const startedAt = normalizeTrackedTimestamp(event.turn.startedAt)
        ?? normalizeTrackedTimestamp(capturedAt)
        ?? Date.now();
      const existing = findTurnInState(state, event.turn.id);
      if (existing) {
        existing.startedAt = startedAt;
      } else {
        state.turns.push({
          id: event.turn.id,
          status: "streaming",
          blocks: [],
          startedAt,
        });
      }
      state.currentTurnId = event.turn.id;
      break;
    }

    case "turn:end": {
      const turn = findTurnInState(state, event.turnId);
      if (!turn) return;
      switch (event.status) {
        case "completed":
          turn.status = "completed";
          break;
        case "stopped":
          turn.status = "interrupted";
          break;
        case "failed":
          turn.status = "error";
          break;
        default:
          turn.status = "completed";
          break;
      }
      turn.endedAt = normalizeTrackedTimestamp(capturedAt) ?? Date.now();
      if (state.currentTurnId === event.turnId) {
        state.currentTurnId = undefined;
      }
      break;
    }

    case "turn:error": {
      const turn = findTurnInState(state, event.turnId);
      if (!turn) return;
      turn.status = "error";
      turn.endedAt = normalizeTrackedTimestamp(capturedAt) ?? Date.now();
      if (state.currentTurnId === event.turnId) {
        state.currentTurnId = undefined;
      }
      break;
    }

    case "block:start": {
      const turn = findTurnInState(state, event.turnId);
      if (!turn) return;
      const blockState: BlockState = {
        block: snapshotNormalizedValue(event.block),
        status: event.block.status === "completed" ? "completed" : "streaming",
      };
      const existingIndex = turn.blocks.findIndex((b) => b.block.id === event.block.id);
      if (existingIndex >= 0) {
        turn.blocks[existingIndex] = blockState;
      } else {
        turn.blocks.push(blockState);
      }
      break;
    }

    case "block:delta": {
      const blockState = findBlockInState(state, event.turnId, event.blockId);
      if (!blockState) return;
      const block = blockState.block;
      if (block.type === "text") {
        (block as TextBlock).text += event.text;
      } else if (block.type === "reasoning") {
        (block as ReasoningBlock).text += event.text;
      }
      break;
    }

    case "block:action:output": {
      const blockState = findBlockInState(state, event.turnId, event.blockId);
      if (!blockState) return;
      const block = blockState.block;
      if (block.type === "action") {
        const actionBlock = block as ActionBlock;
        const combined = actionBlock.action.output + event.output;
        const truncated = truncateUtf8(combined, MAX_RETAINED_ACTION_OUTPUT_UTF8_BYTES);
        actionBlock.action.output = truncated.text;
        if (event.truncation || truncated.omittedBytes > 0) {
          actionBlock.action.truncation = {
            omittedBytes: (actionBlock.action.truncation?.omittedBytes ?? 0)
              + (event.truncation?.omittedBytes ?? 0)
              + truncated.omittedBytes,
            maxRetainedBytes: MAX_RETAINED_ACTION_OUTPUT_UTF8_BYTES,
            sourceRef: event.truncation?.sourceRef
              ?? actionBlock.action.truncation?.sourceRef
              ?? `block:${event.blockId}`,
          };
        }
      }
      break;
    }

    case "block:action:status": {
      const blockState = findBlockInState(state, event.turnId, event.blockId);
      if (!blockState) return;
      const block = blockState.block;
      if (block.type === "action") {
        (block as ActionBlock).action.status = event.status;
      }
      break;
    }

    case "block:action:approval": {
      const blockState = findBlockInState(state, event.turnId, event.blockId);
      if (!blockState) return;
      const block = blockState.block;
      if (block.type === "action") {
        (block as ActionBlock).action.status = "awaiting_approval";
        (block as ActionBlock).action.approval = { ...event.approval };
      }
      break;
    }

    case "block:question:answer": {
      const blockState = findBlockInState(state, event.turnId, event.blockId);
      if (!blockState) return;
      const block = blockState.block;
      if (block.type === "question") {
        const questionBlock = block as QuestionBlock;
        questionBlock.questionStatus = event.questionStatus;
        questionBlock.answer = event.answer ? [...event.answer] : undefined;
      }
      break;
    }

    case "block:end": {
      const blockState = findBlockInState(state, event.turnId, event.blockId);
      if (!blockState) return;
      blockState.status = "completed";
      blockState.block.status = event.status;
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// StateTracker
// ---------------------------------------------------------------------------

export class StateTracker {
  private states = new Map<string, SessionState>();

  /** Initialize state for a newly created session. */
  createSession(sessionId: string, session: Session): void {
    this.states.set(sessionId, {
      session: snapshotNormalizedValue(session),
      turns: [],
      messages: [],
    });
  }

  /** Remove all state for a session. */
  removeSession(sessionId: string): void {
    this.states.delete(sessionId);
  }

  /** Return the full accumulated state for a session. */
  getSessionState(sessionId: string): SessionState | null {
    return this.states.get(sessionId) ?? null;
  }

  /** Return lightweight summaries for every tracked session. */
  getAllSessionSummaries(): SessionSummary[] {
    const summaries: SessionSummary[] = [];

    for (const state of this.states.values()) {
      const currentTurn = state.currentTurnId
        ? state.turns.find((t) => t.id === state.currentTurnId)
        : undefined;

      const lastTurn = state.turns[state.turns.length - 1];
      const startedAt = state.turns[0]?.startedAt ?? Date.now();
      const lastActivityAt = lastTurn?.endedAt ?? lastTurn?.startedAt ?? startedAt;

      summaries.push({
        sessionId: state.session.id,
        name: state.session.name,
        adapterType: state.session.adapterType,
        status: state.session.status,
        turnCount: state.turns.length,
        currentTurnStatus: currentTurn?.status,
        startedAt,
        lastActivityAt,
      });
    }

    return summaries;
  }

  /** Process one session event and update internal state. */
  trackEvent(
    sessionId: string,
    event: AgentSessionStreamEvent,
    capturedAt?: number | string | Date,
  ): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    applySessionStreamEvent(state, event, capturedAt);
  }
}

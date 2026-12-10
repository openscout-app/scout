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
  conflict?: boolean;
}

function mergeUserMessageRows(existing: UserMessage, incoming: UserMessage): UserMessage {
  const clientMessageId = incoming.clientMessageId ?? existing.clientMessageId;
  const prompt = incoming.prompt ?? existing.prompt;

  // Never let a late provisional echo overwrite a canonical observation's id/placement/index.
  if (!existing.provisional && incoming.provisional) {
    const merged: UserMessage = {
      ...existing,
      turnId: existing.turnId ?? incoming.turnId,
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
    };
    delete merged.provisional;
    return merged;
  }

  const merged: UserMessage = {
    ...existing,
    ...incoming,
    turnId: incoming.turnId ?? existing.turnId,
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
  if (!incoming.provisional) {
    delete merged.provisional;
  }
  return merged;
}

/**
 * Upsert one observed `UserMessage` by `id` and/or matching `clientMessageId`,
 * coalescing provisional echo and canonical rows when both match, never letting
 * a late provisional echo downgrade a canonical observation, and preserving
 * previously observed correlation fields when a later observation omits them.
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

  if (idIndex >= 0) {
    const existingById = messages[idIndex]!;
    if (
      existingById.clientMessageId
      && cloned.clientMessageId
      && existingById.clientMessageId !== cloned.clientMessageId
    ) {
      return {
        messages: [...messages],
        merged: existingById,
        replacedIds: [],
        conflict: true,
      };
    }
  }

  // Coalesce both rows ONLY when at least one row is a provisional echo;
  // never coalesce or delete two distinct canonical transcript messages.
  if (idIndex >= 0 && clientIndex >= 0 && idIndex !== clientIndex) {
    const idRow = messages[idIndex]!;
    const clientRow = messages[clientIndex]!;
    if (!idRow.provisional && !clientRow.provisional) {
      return {
        messages: [...messages],
        merged: idRow,
        replacedIds: [],
        conflict: true,
      };
    }
    const keepIdRow = !idRow.provisional || Boolean(clientRow.provisional);
    const winnerIndex = keepIdRow ? idIndex : clientIndex;
    const loserIndex = keepIdRow ? clientIndex : idIndex;
    const winner = messages[winnerIndex]!;
    const loser = messages[loserIndex]!;
    const combined = mergeUserMessageRows(mergeUserMessageRows(loser, winner), cloned);
    const next: UserMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (i === loserIndex) continue;
      next.push(i === winnerIndex ? combined : messages[i]!);
    }
    const replacedIds = loser.id !== combined.id ? [loser.id] : [];
    if (winner.id !== combined.id && !replacedIds.includes(winner.id)) {
      replacedIds.push(winner.id);
    }
    return {
      messages: next,
      merged: combined,
      replacedIds,
    };
  }

  const targetIndex = idIndex >= 0 ? idIndex : clientIndex;
  const existing = messages[targetIndex]!;
  if (idIndex < 0 && !existing.provisional && !cloned.provisional) {
    return {
      messages: [...messages],
      merged: existing,
      replacedIds: [],
      conflict: true,
    };
  }
  const merged = mergeUserMessageRows(existing, cloned);
  const next = [...messages];
  next[targetIndex] = merged;
  return {
    messages: next,
    merged,
    replacedIds: existing.id !== merged.id ? [existing.id] : [],
  };
}

/**
 * Single-pass O(n) coalescing for snapshot restore, returning both the
 * deduplicated messages and a map of any coalesced/upgraded message IDs.
 */
export function coalesceUserMessages(
  messages: readonly UserMessage[],
  sessionId: string,
): { messages: UserMessage[]; idRemap: Map<string, string> } {
  const result: UserMessage[] = [];
  const indexById = new Map<string, number>();
  const indexByClientId = new Map<string, number>();
  const idRemap = new Map<string, string>();
  const removed = new Set<number>();

  const recordRemap = (fromId: string, toId: string): void => {
    if (fromId === toId) return;
    idRemap.set(fromId, toId);
  };

  for (const raw of messages) {
    if (raw.sessionId !== sessionId) continue;
    const incoming = snapshotNormalizedValue(raw);
    const idIdx = indexById.get(incoming.id);
    if (idIdx !== undefined) {
      const existingById = result[idIdx]!;
      if (
        existingById.clientMessageId
        && incoming.clientMessageId
        && existingById.clientMessageId !== incoming.clientMessageId
      ) {
        throw new RangeError(
          `Message ${incoming.id} conflicts on clientMessageId (${existingById.clientMessageId} vs ${incoming.clientMessageId}).`,
        );
      }
    }
    const clientIdx = incoming.clientMessageId
      ? indexByClientId.get(incoming.clientMessageId)
      : undefined;

    if (idIdx === undefined && clientIdx === undefined) {
      const idx = result.length;
      result.push(incoming);
      indexById.set(incoming.id, idx);
      if (incoming.clientMessageId) {
        indexByClientId.set(incoming.clientMessageId, idx);
      }
      continue;
    }

    if (idIdx !== undefined && clientIdx !== undefined && idIdx !== clientIdx) {
      const idRow = result[idIdx]!;
      const clientRow = result[clientIdx]!;
      if (!idRow.provisional && !clientRow.provisional) {
        throw new RangeError(
          `Cannot coalesce two canonical messages (${idRow.id}, ${clientRow.id}) on clientMessageId ${incoming.clientMessageId}.`,
        );
      }
      const keepIdRow = !idRow.provisional || Boolean(clientRow.provisional);
      const winnerIdx = keepIdRow ? idIdx : clientIdx;
      const loserIdx = keepIdRow ? clientIdx : idIdx;
      const winner = result[winnerIdx]!;
      const loser = result[loserIdx]!;
      const merged = mergeUserMessageRows(mergeUserMessageRows(loser, winner), incoming);
      result[winnerIdx] = merged;
      removed.add(loserIdx);
      indexById.delete(loser.id);
      if (winner.id !== merged.id) {
        indexById.delete(winner.id);
        recordRemap(winner.id, merged.id);
      }
      recordRemap(loser.id, merged.id);
      indexById.set(merged.id, winnerIdx);
      if (merged.clientMessageId) {
        indexByClientId.set(merged.clientMessageId, winnerIdx);
      }
      continue;
    }

    const targetIdx = idIdx !== undefined ? idIdx : clientIdx!;
    const existing = result[targetIdx]!;
    if (idIdx === undefined && !existing.provisional && !incoming.provisional) {
      throw new RangeError(
        `Cannot merge two canonical messages (${existing.id}, ${incoming.id}) on clientMessageId ${incoming.clientMessageId}.`,
      );
    }
    const merged = mergeUserMessageRows(existing, incoming);
    result[targetIdx] = merged;
    if (existing.id !== merged.id) {
      indexById.delete(existing.id);
      recordRemap(existing.id, merged.id);
    }
    indexById.set(merged.id, targetIdx);
    if (merged.clientMessageId) {
      indexByClientId.set(merged.clientMessageId, targetIdx);
    }
  }

  // Collapse transitive remaps with path compression (true O(n) even on long alias chains).
  const resolved = new Set<string>();
  for (const [fromId] of idRemap) {
    if (resolved.has(fromId)) continue;
    const path: string[] = [fromId];
    const seen = new Set<string>([fromId]);
    let target = idRemap.get(fromId)!;
    while (idRemap.has(target) && !seen.has(target)) {
      seen.add(target);
      if (resolved.has(target)) {
        target = idRemap.get(target)!;
        break;
      }
      path.push(target);
      target = idRemap.get(target)!;
    }
    for (const node of path) {
      idRemap.set(node, target);
      resolved.add(node);
    }
  }

  const compact = removed.size === 0
    ? result
    : result.filter((_, idx) => !removed.has(idx));
  return { messages: compact, idRemap };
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
      const result = upsertUserMessage(state.messages ?? [], event.message);
      if (!result.conflict) {
        state.messages = result.messages;
      }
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

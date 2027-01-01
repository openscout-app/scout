// Session journal protocol types, pure reducer, and live-to-settled projector.
//
// Browser-safe (zero Node/Bun imports) so scoutd, scout-web, Cloudflare Durable
// Objects, Electron, iOS, and web clients derive the exact same timeline and
// held composer strip from the same settled entries.
//
// Mental model:
// - `Submission` (5 states) is the pending write-ahead overlay while a send is
//   held, dispatched, or unconfirmed.
// - `UserMessage` is an observed human message with one durable `id` per epoch.
// - `JournalEntry` records settled milestones only (5 payload variants, zero
//   streaming deltas) with strict 1-based monotonic cursors and owner timestamps.
// - `createJournalProjector` bridges live `AgentSessionStreamEvent` streams into
//   consecutive settled `JournalEntry` records and atomic `JournalSnapshot`s.

import type { AgentSessionStreamEvent, Block, Session } from "./primitives.js";
import type { ClassifiedPrompt, PromptPart } from "./prompt-parts.js";
import {
  MAX_SESSION_EVENT_UTF8_BYTES,
  snapshotNormalizedValue,
  truncateUtf8,
  utf8ByteLength,
} from "./normalizer.js";
import type { BlockState, SessionState, TurnState } from "../state.js";
import { applySessionStreamEvent, cloneSessionState, upsertUserMessage } from "../state.js";

// ---------------------------------------------------------------------------
// Core types: cursor, observed user message, 5-state submission, 5-variant entry
// ---------------------------------------------------------------------------

/** Monotonic 1-based journal position assigned once by the session owner. */
export interface JournalCursor {
  epoch: string;
  seq: number;
}

export type UserMessagePlacement = "opens_turn" | "mid_turn";

export interface UserMessageTruncation {
  omittedBytes: number;
  maxRetainedBytes: number;
}

export interface UserMessage {
  /** Durable id for this epoch (native transcript/adapter id or byte offset). */
  id: string;
  sessionId: string;
  turnId: string | null;
  /** Shares the turn's block index counter for deterministic interleaving. */
  index: number;
  at: number;
  placement: UserMessagePlacement;
  /** Operator's words after stripping harness markup (bounded for wire safety). */
  text: string;
  truncation?: UserMessageTruncation;
  /** Present only when the prompt carries non-words parts (paste, notice, command, context). */
  prompt?: ClassifiedPrompt;
  /** Set whenever the writer/transport knew Scout's clientMessageId. */
  clientMessageId?: string;
}

export type SubmissionState = "held" | "dispatched" | "unconfirmed" | "landed" | "cancelled";
export type SubmissionIntent = "steer" | "after_turn";
export type SubmissionOutcome = "steered" | "started" | "duplicate";
export type SubmissionProof = "id" | "text";

export interface SubmissionRefusal {
  code: string;
  reason: string;
  retry: "auto" | "operator" | "never";
}

interface SubmissionBase {
  clientMessageId: string;
  sessionId: string;
  intent: SubmissionIntent;
  at: number;
}

export type HeldSubmission = SubmissionBase & {
  state: "held";
  text: string;
  refusal?: SubmissionRefusal;
};

export type DispatchedSubmission = SubmissionBase & {
  state: "dispatched";
  text: string;
};

export type UnconfirmedSubmission = SubmissionBase & {
  state: "unconfirmed";
  text: string;
  code?: string;
  reason?: string;
};

export type LandedSubmission = SubmissionBase & {
  state: "landed";
  text: null;
  messageId: string;
  outcome: SubmissionOutcome;
  proof: SubmissionProof;
};

export type CancelledSubmission = SubmissionBase & {
  state: "cancelled";
  text: null;
};

export type Submission =
  | HeldSubmission
  | DispatchedSubmission
  | UnconfirmedSubmission
  | LandedSubmission
  | CancelledSubmission;

export type SubmitResult =
  | { accepted: false; code: string; reason: string; retry: "auto" | "operator" | "never" }
  | { accepted: true; outcome: SubmissionOutcome | null; submission: Submission }
  | { accepted: "unknown"; submission: UnconfirmedSubmission };

export type JournalPayload =
  | { kind: "session"; session: Session }
  | { kind: "turn"; turnId: string; status: TurnState["status"] }
  | { kind: "block"; block: Block }
  | { kind: "message"; message: UserMessage }
  | { kind: "submission"; submission: Submission };

export interface JournalEntry {
  sessionId: string;
  cursor: JournalCursor;
  /** Owner-assigned epoch milliseconds — deterministic across all replays. */
  at: number;
  payload: JournalPayload;
}

export interface JournalState {
  cursor: JournalCursor | null;
  /** `session.messages` is the single canonical observed-messages collection. */
  session: SessionState;
  submissions: Record<string, Submission>;
}

export interface JournalSnapshot {
  cursor: JournalCursor;
  session: SessionState;
  submissions: readonly Submission[];
}

export type TimelineItem =
  | { kind: "message"; message: UserMessage }
  | { kind: "block"; turnId: string; block: BlockState }
  | { kind: "submission"; submission: DispatchedSubmission | UnconfirmedSubmission };

// ---------------------------------------------------------------------------
// Wire-budget bounding for UserMessage (SCO-042-C009)
// ---------------------------------------------------------------------------

const MAX_PROMPT_PART_CHARS = 1200;

function clipText(value: string, maxChars = MAX_PROMPT_PART_CHARS): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function compactUserMessagePrompt(prompt: ClassifiedPrompt): ClassifiedPrompt | undefined {
  if (!prompt.parts.some((part) => part.kind !== "words")) return undefined;
  const parts: PromptPart[] = prompt.parts.map((part): PromptPart => {
    switch (part.kind) {
      case "words":
        return { kind: "words", text: clipText(part.text) };
      case "paste":
      case "output":
        return { ...part, text: clipText(part.text) };
      case "notice":
      case "context":
        return part.text ? { ...part, text: clipText(part.text) } : part;
      default:
        return part;
    }
  });
  return { parts, words: clipText(prompt.words), harnessOnly: prompt.harnessOnly };
}

function serializedUserMessageEventBytes(message: UserMessage): number {
  return utf8ByteLength(JSON.stringify({ event: "user:message", sessionId: message.sessionId, message }));
}

/**
 * Normalize a `UserMessage` so its serialized `user:message` event stays within
 * `MAX_SESSION_EVENT_UTF8_BYTES` (64 KiB) without duplicating plain text.
 */
export function boundUserMessage(
  message: UserMessage,
  maxSerializedBytes = MAX_SESSION_EVENT_UTF8_BYTES,
): UserMessage {
  const compacted = message.prompt ? compactUserMessagePrompt(message.prompt) : undefined;
  let candidate: UserMessage = { ...message };
  if (compacted) candidate.prompt = compacted;
  else delete candidate.prompt;

  if (serializedUserMessageEventBytes(candidate) <= maxSerializedBytes) return candidate;

  if (candidate.prompt) {
    candidate = { ...candidate };
    delete candidate.prompt;
    if (serializedUserMessageEventBytes(candidate) <= maxSerializedBytes) return candidate;
  }

  const originalBytes = utf8ByteLength(candidate.text);
  const emptyProbe: UserMessage = {
    ...candidate,
    text: "",
    truncation: { omittedBytes: originalBytes, maxRetainedBytes: 0 },
  };
  if (serializedUserMessageEventBytes(emptyProbe) > maxSerializedBytes) {
    throw new RangeError(
      `UserMessage envelope alone exceeds ${maxSerializedBytes} bytes (id length ${candidate.id.length}).`,
    );
  }

  let low = 0;
  let high = originalBytes;
  let bestText = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const attempt = truncateUtf8(candidate.text, mid);
    const retainedBytes = originalBytes - attempt.omittedBytes;
    const probe: UserMessage = {
      ...candidate,
      text: attempt.text,
      truncation: { omittedBytes: attempt.omittedBytes, maxRetainedBytes: retainedBytes },
    };
    if (serializedUserMessageEventBytes(probe) <= maxSerializedBytes) {
      bestText = attempt.text;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const retainedBytes = utf8ByteLength(bestText);
  return {
    ...candidate,
    text: bestText,
    truncation: { omittedBytes: Math.max(0, originalBytes - retainedBytes), maxRetainedBytes: retainedBytes },
  };
}

// ---------------------------------------------------------------------------
// State creation, atomic restore, and pure reducer
// ---------------------------------------------------------------------------

function isPending(sub: Submission): sub is DispatchedSubmission | UnconfirmedSubmission {
  return sub.state === "dispatched" || sub.state === "unconfirmed";
}

function isActive(sub: Submission): sub is HeldSubmission | DispatchedSubmission | UnconfirmedSubmission {
  return sub.state === "held" || sub.state === "dispatched" || sub.state === "unconfirmed";
}

function isValidSeq(seq: number, min: number): boolean {
  return Number.isSafeInteger(seq) && seq >= min;
}

function canTransition(existing: Submission | undefined, incoming: Submission): boolean {
  if (!existing) return true;
  if (existing.state === "cancelled") return false;
  if (existing.state === "landed") return incoming.state === "landed" && incoming.messageId === existing.messageId;
  if (existing.state === "unconfirmed") return incoming.state === "landed" || incoming.state === "cancelled";
  if (existing.state === "dispatched" && incoming.state === "held") return incoming.refusal !== undefined;
  return true;
}

function landFromMessage(
  sub: HeldSubmission | DispatchedSubmission | UnconfirmedSubmission,
  message: UserMessage,
): LandedSubmission {
  return {
    clientMessageId: sub.clientMessageId,
    sessionId: sub.sessionId,
    intent: sub.intent,
    at: sub.at,
    state: "landed",
    text: null,
    messageId: message.id,
    outcome: message.placement === "mid_turn" ? "steered" : "started",
    proof: "id",
  };
}

function matchesSession(sessionId: string, entry: JournalEntry): boolean {
  if (entry.sessionId !== sessionId) return false;
  switch (entry.payload.kind) {
    case "session":
      return entry.payload.session.id === sessionId;
    case "message":
      return entry.payload.message.sessionId === sessionId;
    case "submission":
      return entry.payload.submission.sessionId === sessionId;
    case "turn":
    case "block":
      return true;
  }
}

export function createJournalState(session: Session): JournalState {
  return {
    cursor: null,
    session: { session: snapshotNormalizedValue(session), turns: [], messages: [] },
    submissions: {},
  };
}

export function restoreJournalState(snapshot: JournalSnapshot): JournalState {
  if (!isValidSeq(snapshot.cursor.seq, 0)) {
    throw new RangeError(`Invalid journal snapshot cursor seq: ${String(snapshot.cursor.seq)}`);
  }
  const session = cloneSessionState(snapshot.session);
  const sessionId = session.session.id;

  // Single-pass O(n) message deduplication by id + session filtering.
  const messages: UserMessage[] = [];
  const indexById = new Map<string, number>();
  const idByClientId = new Map<string, string>();

  const bindClientId = (messageId: string, clientMessageId: string): void => {
    const owner = idByClientId.get(clientMessageId);
    if (owner && owner !== messageId) {
      throw new RangeError(
        `Conflicting clientMessageId ${clientMessageId} across messages ${owner} and ${messageId}.`,
      );
    }
    idByClientId.set(clientMessageId, messageId);
  };

  for (const raw of session.messages ?? []) {
    if (raw.sessionId !== sessionId) continue;
    const incoming = snapshotNormalizedValue(raw);
    if (incoming.clientMessageId) bindClientId(incoming.id, incoming.clientMessageId);

    const idx = indexById.get(incoming.id);
    if (idx === undefined) {
      indexById.set(incoming.id, messages.length);
      messages.push(incoming);
    } else {
      const existing = messages[idx];
      if (existing.clientMessageId && incoming.clientMessageId && existing.clientMessageId !== incoming.clientMessageId) {
        throw new RangeError(
          `Message ${incoming.id} conflicts on clientMessageId (${existing.clientMessageId} vs ${incoming.clientMessageId}).`,
        );
      }
      const clientMessageId = incoming.clientMessageId ?? existing.clientMessageId;
      const prompt = incoming.prompt ?? existing.prompt;
      messages[idx] = {
        ...existing,
        ...incoming,
        turnId: incoming.turnId ?? existing.turnId,
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      };
      if (clientMessageId) bindClientId(incoming.id, clientMessageId);
    }
  }
  session.messages = messages;

  const submissions: Record<string, Submission> = {};
  for (const raw of snapshot.submissions) {
    if (raw.sessionId !== sessionId) continue;
    const sub = snapshotNormalizedValue(raw);
    if (isActive(sub)) {
      const matchedId = idByClientId.get(sub.clientMessageId);
      const index = matchedId === undefined ? undefined : indexById.get(matchedId);
      const matched = index === undefined ? undefined : messages[index];
      submissions[sub.clientMessageId] = matched ? landFromMessage(sub, matched) : sub;
    } else if (sub.state === "landed") {
      const targetIdx = indexById.get(sub.messageId);
      if (targetIdx === undefined) {
        throw new RangeError(`Landed submission ${sub.clientMessageId} references missing message ${sub.messageId}.`);
      }
      const target = messages[targetIdx];
      if (target.clientMessageId && target.clientMessageId !== sub.clientMessageId) {
        throw new RangeError(
          `Landed submission ${sub.clientMessageId} conflicts with message ${target.id} clientMessageId ${target.clientMessageId}.`,
        );
      }
      if (!target.clientMessageId) {
        bindClientId(target.id, sub.clientMessageId);
        messages[targetIdx] = { ...target, clientMessageId: sub.clientMessageId };
      }
      submissions[sub.clientMessageId] = sub;
    } else {
      submissions[sub.clientMessageId] = sub;
    }
  }

  return { cursor: { ...snapshot.cursor }, session, submissions };
}

/**
 * Pure journal reducer.
 *
 * - Ignores foreign-session entries without advancing `cursor`.
 * - Unsnapshotted journal (`cursor === null`) requires `seq === 1`.
 * - Epoch mismatch, `seq` gap, fractional `seq`, or conflict returns `"resync"`.
 * - Overlapping replays (`seq <= cursor.seq` in the same epoch) are O(1) no-ops.
 */
export function reduceJournal(state: JournalState, entry: JournalEntry): JournalState | "resync" {
  if (!matchesSession(state.session.session.id, entry)) return state;
  if (!isValidSeq(entry.cursor.seq, 1)) return "resync";

  if (state.cursor === null) {
    if (entry.cursor.seq !== 1) return "resync";
  } else {
    if (entry.cursor.epoch !== state.cursor.epoch) return "resync";
    if (entry.cursor.seq <= state.cursor.seq) return state;
    if (entry.cursor.seq !== state.cursor.seq + 1) return "resync";
  }

  const nextCursor: JournalCursor = { ...entry.cursor };

  switch (entry.payload.kind) {
    case "session":
      return {
        cursor: nextCursor,
        session: { ...state.session, session: snapshotNormalizedValue(entry.payload.session) },
        submissions: state.submissions,
      };

    case "turn": {
      const { turnId, status } = entry.payload;
      const idx = state.session.turns.findIndex((turn) => turn.id === turnId);
      const turns = [...state.session.turns];
      if (idx >= 0) {
        const existing = turns[idx];
        turns[idx] = {
          ...existing,
          status,
          ...(status !== "streaming" ? { endedAt: existing.endedAt ?? entry.at } : {}),
        };
      } else {
        turns.push({
          id: turnId,
          status,
          blocks: [],
          startedAt: entry.at,
          ...(status !== "streaming" ? { endedAt: entry.at } : {}),
        });
      }
      const currentTurnId = status === "streaming"
        ? turnId
        : state.session.currentTurnId === turnId
          ? undefined
          : state.session.currentTurnId;
      return {
        cursor: nextCursor,
        session: { ...state.session, turns, currentTurnId },
        submissions: state.submissions,
      };
    }

    case "block": {
      const block = snapshotNormalizedValue(entry.payload.block);
      const blockState: BlockState = {
        block,
        status: block.status === "completed" || block.status === "failed" ? "completed" : "streaming",
      };
      const turnIdx = state.session.turns.findIndex((turn) => turn.id === block.turnId);
      const turns = [...state.session.turns];
      let currentTurnId = state.session.currentTurnId;

      if (turnIdx >= 0) {
        const turn = turns[turnIdx];
        const blockIdx = turn.blocks.findIndex((item) => item.block.id === block.id);
        const blocks = [...turn.blocks];
        if (blockIdx >= 0) blocks[blockIdx] = blockState;
        else blocks.push(blockState);
        turns[turnIdx] = { ...turn, blocks };
      } else {
        turns.push({ id: block.turnId, status: "streaming", blocks: [blockState], startedAt: entry.at });
        currentTurnId = block.turnId;
      }

      return {
        cursor: nextCursor,
        session: { ...state.session, turns, ...(currentTurnId !== undefined ? { currentTurnId } : {}) },
        submissions: state.submissions,
      };
    }

    case "message": {
      const upserted = upsertUserMessage(state.session.messages ?? [], entry.payload.message);
      if (upserted.conflict) return "resync";
      let submissions = state.submissions;
      const clientId = upserted.merged.clientMessageId;
      if (clientId) {
        const existingSub = state.submissions[clientId];
        if (existingSub && isActive(existingSub)) {
          submissions = { ...state.submissions, [clientId]: landFromMessage(existingSub, upserted.merged) };
        }
      }
      return {
        cursor: nextCursor,
        session: { ...state.session, messages: upserted.messages },
        submissions,
      };
    }

    case "submission": {
      const incoming = snapshotNormalizedValue(entry.payload.submission);
      if (!canTransition(state.submissions[incoming.clientMessageId], incoming)) {
        return { cursor: nextCursor, session: state.session, submissions: state.submissions };
      }

      let messages = state.session.messages ?? [];
      let messagesChanged = false;
      let resolved: Submission = incoming;

      if (incoming.state === "landed") {
        const target = messages.find((message) => message.id === incoming.messageId);
        if (!target || (target.clientMessageId && target.clientMessageId !== incoming.clientMessageId)) {
          return "resync";
        }
        if (!target.clientMessageId) {
          const upserted = upsertUserMessage(messages, { ...target, clientMessageId: incoming.clientMessageId });
          if (upserted.conflict) return "resync";
          messages = upserted.messages;
          messagesChanged = true;
        }
      } else if (isActive(incoming)) {
        const sessionId = state.session.session.id;
        const matched = messages.find(
          (message) => message.sessionId === sessionId && message.clientMessageId === incoming.clientMessageId,
        );
        if (matched) resolved = landFromMessage(incoming, matched);
      }

      return {
        cursor: nextCursor,
        session: messagesChanged ? { ...state.session, messages } : state.session,
        submissions: { ...state.submissions, [resolved.clientMessageId]: resolved },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Live-to-settled projector (bridges streaming events -> journal entries)
// ---------------------------------------------------------------------------

export interface JournalProjector {
  readonly cursor: JournalCursor;
  /** Settled journal state derived strictly from emitted `JournalEntry`s. */
  readonly state: JournalState;
  /** Live session state including in-flight streaming deltas. */
  readonly liveSession: SessionState;
  /**
   * Ingest one live `AgentSessionStreamEvent`. Ephemeral deltas update
   * `liveSession` without advancing `cursor.seq`; settled milestones return
   * the next consecutive `JournalEntry`.
   */
  ingest(event: AgentSessionStreamEvent, at: number): JournalEntry | null;
  /** Emit a `Submission` transition as the next consecutive `JournalEntry`. */
  recordSubmission(submission: Submission, at: number): JournalEntry | null;
  /** Atomic snapshot at the current cursor (live open turn + submissions). */
  snapshot(): JournalSnapshot;
}

function eventSessionId(event: AgentSessionStreamEvent): string {
  return event.event === "session:update" ? event.session.id : event.sessionId;
}

export function createJournalProjector(session: Session, epoch: string): JournalProjector {
  const sessionId = session.id;
  const liveSession: SessionState = {
    session: snapshotNormalizedValue(session),
    turns: [],
    messages: [],
  };
  let state = createJournalState(session);
  let seq = 0;

  const commit = (payload: JournalPayload, at: number): JournalEntry | null => {
    const entry: JournalEntry = {
      sessionId,
      cursor: { epoch, seq: seq + 1 },
      at,
      payload,
    };
    const next = reduceJournal(state, entry);
    if (next === "resync" || next === state) return null;
    seq += 1;
    state = next;
    return entry;
  };

  return {
    get cursor(): JournalCursor {
      return { epoch, seq };
    },
    get state(): JournalState {
      return state;
    },
    get liveSession(): SessionState {
      return liveSession;
    },

    ingest(event: AgentSessionStreamEvent, at: number): JournalEntry | null {
      if (eventSessionId(event) !== sessionId) return null;
      applySessionStreamEvent(liveSession, event, at);

      switch (event.event) {
        case "session:update":
        case "session:closed":
          return commit({ kind: "session", session: snapshotNormalizedValue(liveSession.session) }, at);

        case "user:message": {
          const message = boundUserMessage(event.message);
          return commit({ kind: "message", message }, at);
        }

        case "turn:start": {
          const turn = liveSession.turns.find((t) => t.id === event.turn.id);
          return commit({ kind: "turn", turnId: event.turn.id, status: "streaming" }, turn?.startedAt ?? at);
        }

        case "turn:end":
        case "turn:error": {
          const turn = liveSession.turns.find((t) => t.id === event.turnId);
          if (!turn) return null;
          return commit({ kind: "turn", turnId: event.turnId, status: turn.status }, turn.endedAt ?? at);
        }

        case "block:start": {
          if (event.block.type !== "question" || event.block.questionStatus !== "awaiting_answer") {
            return null;
          }
          const turn = liveSession.turns.find((t) => t.id === event.turnId);
          const blockState = turn?.blocks.find((b) => b.block.id === event.block.id);
          if (!blockState) return null;
          return commit({ kind: "block", block: snapshotNormalizedValue(blockState.block) }, at);
        }

        case "block:end":
        case "block:action:approval":
        case "block:question:answer": {
          const turn = liveSession.turns.find((t) => t.id === event.turnId);
          const blockState = turn?.blocks.find((b) => b.block.id === event.blockId);
          if (!blockState) return null;
          return commit({ kind: "block", block: snapshotNormalizedValue(blockState.block) }, at);
        }

        // Ephemeral streaming deltas and status chatter never consume journal seq.
        case "block:delta":
        case "block:action:output":
        case "block:action:status":
          return null;
      }
    },

    recordSubmission(submission: Submission, at: number): JournalEntry | null {
      const entry = commit({ kind: "submission", submission }, at);
      if (entry && state.session.messages) {
        liveSession.messages = state.session.messages.map(snapshotNormalizedValue);
      }
      return entry;
    },

    snapshot(): JournalSnapshot {
      return {
        cursor: { epoch, seq },
        session: cloneSessionState(liveSession),
        submissions: Object.values(state.submissions).map(snapshotNormalizedValue),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Derived views: timeline & held composer strip
// ---------------------------------------------------------------------------

/**
 * Derive the ordered conversation timeline:
 * - Each turn's observed user messages and agent blocks interleaved by `index`
 *   (with user messages ahead of blocks on a tie).
 * - Unattached user messages placed by `at` (preserving stable arrival order).
 * - Pending (`dispatched` / `unconfirmed`) submissions appended at the tail.
 */
export function deriveTimeline(state: JournalState): TimelineItem[] {
  const turns = state.session.turns;
  const messages = state.session.messages ?? [];
  const messagesByTurn = new Map<string, UserMessage[]>();
  const unattached: UserMessage[] = [];
  const turnIds = new Set(turns.map((turn) => turn.id));

  for (const message of messages) {
    if (message.turnId && turnIds.has(message.turnId)) {
      const bucket = messagesByTurn.get(message.turnId);
      if (bucket) bucket.push(message);
      else messagesByTurn.set(message.turnId, [message]);
    } else {
      unattached.push(message);
    }
  }

  unattached.sort((left, right) => left.at - right.at);
  let unattachedIdx = 0;
  const items: TimelineItem[] = [];

  for (const turn of turns) {
    while (unattachedIdx < unattached.length && unattached[unattachedIdx].at <= turn.startedAt) {
      items.push({ kind: "message", message: unattached[unattachedIdx] });
      unattachedIdx += 1;
    }

    const entries: Array<
      | { order: number; tie: 0; seq: number; item: Extract<TimelineItem, { kind: "message" }> }
      | { order: number; tie: 1; seq: number; item: Extract<TimelineItem, { kind: "block" }> }
    > = [];

    const turnMessages = messagesByTurn.get(turn.id) ?? [];
    for (let i = 0; i < turnMessages.length; i += 1) {
      const message = turnMessages[i];
      entries.push({ order: message.index, tie: 0, seq: i, item: { kind: "message", message } });
    }
    for (let i = 0; i < turn.blocks.length; i += 1) {
      const block = turn.blocks[i];
      entries.push({ order: block.block.index, tie: 1, seq: i, item: { kind: "block", turnId: turn.id, block } });
    }

    entries.sort((a, b) => a.order - b.order || a.tie - b.tie || a.seq - b.seq);
    for (const entry of entries) items.push(entry.item);
  }

  while (unattachedIdx < unattached.length) {
    items.push({ kind: "message", message: unattached[unattachedIdx] });
    unattachedIdx += 1;
  }

  const pending = Object.values(state.submissions)
    .filter(isPending)
    .sort((left, right) => left.at - right.at);
  for (const submission of pending) {
    items.push({ kind: "submission", submission });
  }

  return items;
}

/** Derive the composer strip: strictly `held` submissions, oldest first. */
export function deriveHeld(state: JournalState): HeldSubmission[] {
  return Object.values(state.submissions)
    .filter((sub): sub is HeldSubmission => sub.state === "held")
    .sort((left, right) => left.at - right.at);
}

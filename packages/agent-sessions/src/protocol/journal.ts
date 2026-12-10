// Session journal protocol types and pure reducer.
//
// Browser-safe (zero Node/Bun imports) so scoutd, scout-web, Cloudflare Durable
// Objects, Electron, iOS, and web clients derive the exact same timeline and
// held composer strip from the same settled entries.
//
// Streaming deltas (block:delta, block:action:output) are NOT journal entries —
// they stay ephemeral on AgentSessionStreamEvent, and a reconnect re-reads the
// current snapshot. The journal records settled milestones only: session updates,
// turns, self-contained blocks, observed user messages, and submissions.

import type { Block, Session } from "./primitives.js";
import type { ClassifiedPrompt, PromptPart } from "./prompt-parts.js";
import {
  MAX_SESSION_EVENT_UTF8_BYTES,
  snapshotNormalizedValue,
  truncateUtf8,
  utf8ByteLength,
} from "./normalizer.js";
import type { BlockState, SessionState, TurnState } from "../state.js";
import { cloneSessionState, coalesceUserMessages, upsertUserMessage } from "../state.js";

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

/** Monotonic 1-based journal position assigned once by the session owner. */
export interface JournalCursor {
  epoch: string;
  seq: number;
}

// ---------------------------------------------------------------------------
// UserMessage — observed human input from a transcript or owned adapter
// ---------------------------------------------------------------------------

export type UserMessagePlacement = "opens_turn" | "mid_turn";

export interface UserMessageTruncation {
  omittedBytes: number;
  maxRetainedBytes: number;
}

export interface UserMessage {
  /** Transport/transcript id when available, else the source line's byte offset. */
  id: string;
  sessionId: string;
  /** The turn this prompt opened or was injected into, if known. */
  turnId: string | null;
  /** Shares the turn's block index counter for deterministic interleaving. */
  index: number;
  /** Epoch milliseconds. */
  at: number;
  placement: UserMessagePlacement;
  /** Operator's words after stripping harness markup (bounded for wire safety). */
  text: string;
  /** Present when `text` was truncated to stay within the 64 KiB event budget. */
  truncation?: UserMessageTruncation;
  /** Structured prompt parts when non-words parts (paste, notice, command, context) exist. */
  prompt?: ClassifiedPrompt;
  /** Set whenever the writer/transport knew Scout's clientMessageId. */
  clientMessageId?: string;
  /** True for temporary pre-transcript echoes; canonical observations omit or set false. */
  provisional?: boolean;
}

const MAX_PROMPT_PART_CHARS = 1200;

function clipPromptText(value: string, maxChars = MAX_PROMPT_PART_CHARS): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function compactUserMessagePrompt(prompt: ClassifiedPrompt): ClassifiedPrompt | undefined {
  const hasNonWordsPart = prompt.parts.some((part) => part.kind !== "words");
  if (!hasNonWordsPart) {
    return undefined;
  }
  const parts: PromptPart[] = prompt.parts.map((part): PromptPart => {
    switch (part.kind) {
      case "words":
        return { kind: "words", text: clipPromptText(part.text) };
      case "paste":
      case "output":
        return { ...part, text: clipPromptText(part.text) };
      case "notice":
        return part.text ? { ...part, text: clipPromptText(part.text) } : part;
      case "context":
        return part.text ? { ...part, text: clipPromptText(part.text) } : part;
      default:
        return part;
    }
  });
  return {
    parts,
    words: clipPromptText(prompt.words),
    harnessOnly: prompt.harnessOnly,
  };
}

function serializedUserMessageEventBytes(message: UserMessage): number {
  return utf8ByteLength(JSON.stringify({
    event: "user:message",
    sessionId: message.sessionId,
    message,
  }));
}

/**
 * Normalize a `UserMessage` so its serialized `user:message` event stays under
 * `MAX_SESSION_EVENT_UTF8_BYTES` (SCO-042-C009) without duplicating plain text.
 */
export function boundUserMessage(
  message: UserMessage,
  maxSerializedBytes = MAX_SESSION_EVENT_UTF8_BYTES,
): UserMessage {
  const compactedPrompt = message.prompt ? compactUserMessagePrompt(message.prompt) : undefined;
  let candidate: UserMessage = {
    ...message,
  };
  if (compactedPrompt) {
    candidate.prompt = compactedPrompt;
  } else {
    delete candidate.prompt;
  }

  if (serializedUserMessageEventBytes(candidate) <= maxSerializedBytes) {
    return candidate;
  }

  // Drop optional prompt metadata first if it pushes the envelope over budget.
  if (candidate.prompt) {
    const withoutPrompt: UserMessage = { ...candidate };
    delete withoutPrompt.prompt;
    candidate = withoutPrompt;
    if (serializedUserMessageEventBytes(candidate) <= maxSerializedBytes) {
      return candidate;
    }
  }

  const originalBytes = utf8ByteLength(candidate.text);
  const emptyProbe: UserMessage = {
    ...candidate,
    text: "",
    truncation: {
      omittedBytes: originalBytes,
      maxRetainedBytes: 0,
    },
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
      truncation: {
        omittedBytes: attempt.omittedBytes,
        maxRetainedBytes: retainedBytes,
      },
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
    truncation: {
      omittedBytes: Math.max(0, originalBytes - retainedBytes),
      maxRetainedBytes: retainedBytes,
    },
  };
}

// ---------------------------------------------------------------------------
// Submission — Scout's own 5-state write-ahead overlay, keyed by clientMessageId
// ---------------------------------------------------------------------------

export type SubmissionState =
  | "held"
  | "dispatched"
  | "unconfirmed"
  | "landed"
  | "cancelled";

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
  /** Epoch milliseconds when submitted. */
  at: number;
}

export type HeldSubmission = SubmissionBase & {
  state: "held";
  /** Retained while active so every device renders the composer strip cleanly. */
  text: string;
  /** Present when a prior send attempt was refused pre-commit (nothing sent). */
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
  /** True only when `outcome` was provisionally inferred from a pre-transcript echo. */
  outcomeProvisional?: boolean;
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

// ---------------------------------------------------------------------------
// Settled journal entries, state, and atomic snapshot
// ---------------------------------------------------------------------------

export type JournalPayload =
  | { kind: "session"; session: Session }
  | { kind: "turn"; turnId: string; status: TurnState["status"] }
  | { kind: "block"; block: Block }
  | { kind: "message"; message: UserMessage }
  | { kind: "submission"; submission: Submission; message?: undefined }
  | { kind: "submission"; submission: LandedSubmission; message: UserMessage };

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
// State creation, atomic restore, and pure reducer
// ---------------------------------------------------------------------------

function isPendingSubmission(
  submission: Submission,
): submission is DispatchedSubmission | UnconfirmedSubmission {
  return submission.state === "dispatched" || submission.state === "unconfirmed";
}

function isActiveSubmission(
  submission: Submission,
): submission is HeldSubmission | DispatchedSubmission | UnconfirmedSubmission {
  return submission.state === "held" || submission.state === "dispatched" || submission.state === "unconfirmed";
}

function isValidSeq(seq: number, min: number): boolean {
  return Number.isSafeInteger(seq) && seq >= min;
}

function canTransitionSubmission(existing: Submission | undefined, incoming: Submission): boolean {
  if (!existing) return true;
  if (existing.state === "cancelled") return false;
  if (existing.state === "landed") {
    // State stays strictly terminal; authoritative landed receipts may refine messageId/outcome/proof.
    return incoming.state === "landed";
  }
  if (existing.state === "unconfirmed") {
    return incoming.state === "landed" || incoming.state === "cancelled";
  }
  if (existing.state === "dispatched" && incoming.state === "held") {
    // Only an explicit pre-commit refusal may return a dispatched send to held.
    return incoming.refusal !== undefined;
  }
  return true;
}

function toLandedFromMessage(
  submission: HeldSubmission | DispatchedSubmission | UnconfirmedSubmission,
  message: UserMessage,
): LandedSubmission {
  return {
    clientMessageId: submission.clientMessageId,
    sessionId: submission.sessionId,
    intent: submission.intent,
    at: submission.at,
    state: "landed",
    text: null,
    messageId: message.id,
    outcome: message.placement === "mid_turn" ? "steered" : "started",
    proof: "id",
    ...(message.provisional ? { outcomeProvisional: true } : {}),
  };
}

function entryMatchesSession(sessionId: string, entry: JournalEntry): boolean {
  if (entry.sessionId !== sessionId) return false;
  switch (entry.payload.kind) {
    case "session":
      return entry.payload.session.id === sessionId;
    case "message":
      return entry.payload.message.sessionId === sessionId;
    case "submission":
      return (
        entry.payload.submission.sessionId === sessionId
        && (entry.payload.message === undefined || entry.payload.message.sessionId === sessionId)
      );
    case "turn":
    case "block":
      return true;
  }
}

export function createJournalState(session: Session): JournalState {
  return {
    cursor: null,
    session: {
      session: snapshotNormalizedValue(session),
      turns: [],
      messages: [],
    },
    submissions: {},
  };
}

export function restoreJournalState(snapshot: JournalSnapshot): JournalState {
  if (!isValidSeq(snapshot.cursor.seq, 0)) {
    throw new RangeError(`Invalid journal snapshot cursor seq: ${String(snapshot.cursor.seq)}`);
  }
  const session = cloneSessionState(snapshot.session);
  const sessionId = session.session.id;

  // Pre-attach clientMessageId links declared by landed submissions so restore
  // coalesces provisional echoes and canonical transcript rows in one pass.
  const rawMessages: UserMessage[] = [];
  for (const message of session.messages ?? []) {
    if (message.sessionId === sessionId) {
      rawMessages.push(message);
    }
  }
  const rawById = new Map<string, UserMessage>();
  for (const message of rawMessages) {
    rawById.set(message.id, message);
  }
  const linkedMessages = [...rawMessages];
  for (const rawSub of snapshot.submissions) {
    if (rawSub.sessionId !== sessionId || rawSub.state !== "landed") continue;
    const target = rawById.get(rawSub.messageId);
    if (!target) continue;
    if (target.clientMessageId && target.clientMessageId !== rawSub.clientMessageId) {
      throw new RangeError(
        `Landed submission ${rawSub.clientMessageId} conflicts with message ${target.id} clientMessageId ${target.clientMessageId}.`,
      );
    }
    if (!target.clientMessageId) {
      linkedMessages.push({ ...target, clientMessageId: rawSub.clientMessageId });
    }
  }

  const { messages: filteredMessages, idRemap } = coalesceUserMessages(
    linkedMessages,
    sessionId,
  );
  session.messages = filteredMessages;

  const messageById = new Map<string, UserMessage>();
  const messageByClientId = new Map<string, UserMessage>();
  for (const message of filteredMessages) {
    messageById.set(message.id, message);
    if (message.clientMessageId) {
      messageByClientId.set(message.clientMessageId, message);
    }
  }

  const submissions: Record<string, Submission> = {};
  for (const raw of snapshot.submissions) {
    if (raw.sessionId !== sessionId) continue;
    const sub = snapshotNormalizedValue(raw);
    if (isActiveSubmission(sub)) {
      const matched = messageByClientId.get(sub.clientMessageId);
      if (matched) {
        submissions[sub.clientMessageId] = toLandedFromMessage(sub, matched);
        continue;
      }
      submissions[sub.clientMessageId] = sub;
      continue;
    }
    if (sub.state === "landed") {
      const remappedId = idRemap.get(sub.messageId) ?? sub.messageId;
      const target = messageById.get(remappedId);
      if (!target) {
        throw new RangeError(
          `Landed submission ${sub.clientMessageId} references missing message ${remappedId}.`,
        );
      }
      if (target.clientMessageId && target.clientMessageId !== sub.clientMessageId) {
        throw new RangeError(
          `Landed submission ${sub.clientMessageId} conflicts with message ${target.id} clientMessageId ${target.clientMessageId}.`,
        );
      }
      const nextSub: LandedSubmission = {
        ...sub,
        messageId: target.id,
      };
      if (nextSub.outcomeProvisional && !target.provisional) {
        nextSub.outcome = target.placement === "mid_turn" ? "steered" : "started";
        delete nextSub.outcomeProvisional;
      }
      submissions[sub.clientMessageId] = nextSub;
      continue;
    }
    submissions[sub.clientMessageId] = sub;
  }

  return {
    cursor: { ...snapshot.cursor },
    session,
    submissions,
  };
}

/**
 * Pure journal reducer.
 *
 * - Ignores entries belonging to another session without advancing `cursor`.
 * - Empty unsnapshotted journal (`cursor === null`) requires `seq === 1`.
 * - Different `epoch` or a `seq` gap (`entry.cursor.seq > state.cursor.seq + 1`)
 *   returns `"resync"` so the caller fetches a fresh `JournalSnapshot`.
 * - Overlapping replays (`entry.cursor.seq <= state.cursor.seq` in the same
 *   epoch) are O(1) no-ops returning `state` unchanged.
 */
export function reduceJournal(
  state: JournalState,
  entry: JournalEntry,
): JournalState | "resync" {
  if (!entryMatchesSession(state.session.session.id, entry)) {
    return state;
  }

  if (!isValidSeq(entry.cursor.seq, 1)) {
    return "resync";
  }

  if (state.cursor === null) {
    if (entry.cursor.seq !== 1) {
      return "resync";
    }
  } else {
    if (entry.cursor.epoch !== state.cursor.epoch) {
      return "resync";
    }
    if (entry.cursor.seq <= state.cursor.seq) {
      return state;
    }
    if (entry.cursor.seq !== state.cursor.seq + 1) {
      return "resync";
    }
  }

  const nextCursor: JournalCursor = { ...entry.cursor };

  switch (entry.payload.kind) {
    case "session": {
      return {
        cursor: nextCursor,
        session: {
          ...state.session,
          session: snapshotNormalizedValue(entry.payload.session),
        },
        submissions: state.submissions,
      };
    }

    case "turn": {
      const { turnId, status } = entry.payload;
      const existingIndex = state.session.turns.findIndex((turn) => turn.id === turnId);
      const turns = [...state.session.turns];
      if (existingIndex >= 0) {
        const existing = turns[existingIndex]!;
        turns[existingIndex] = {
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
      const nextCurrentTurnId = status === "streaming"
        ? turnId
        : state.session.currentTurnId === turnId
          ? undefined
          : state.session.currentTurnId;

      return {
        cursor: nextCursor,
        session: {
          ...state.session,
          turns,
          ...(nextCurrentTurnId !== undefined ? { currentTurnId: nextCurrentTurnId } : { currentTurnId: undefined }),
        },
        submissions: state.submissions,
      };
    }

    case "block": {
      const block = snapshotNormalizedValue(entry.payload.block);
      const blockState: BlockState = {
        block,
        status: block.status === "completed" || block.status === "failed"
          ? "completed"
          : "streaming",
      };
      const turnIndex = state.session.turns.findIndex((turn) => turn.id === block.turnId);
      const turns = [...state.session.turns];
      let currentTurnId = state.session.currentTurnId;

      if (turnIndex >= 0) {
        const turn = turns[turnIndex]!;
        const blockIndex = turn.blocks.findIndex((item) => item.block.id === block.id);
        const blocks = [...turn.blocks];
        if (blockIndex >= 0) {
          blocks[blockIndex] = blockState;
        } else {
          blocks.push(blockState);
        }
        turns[turnIndex] = { ...turn, blocks };
      } else {
        turns.push({
          id: block.turnId,
          status: "streaming",
          blocks: [blockState],
          startedAt: entry.at,
        });
        currentTurnId = block.turnId;
      }

      return {
        cursor: nextCursor,
        session: {
          ...state.session,
          turns,
          ...(currentTurnId !== undefined ? { currentTurnId } : {}),
        },
        submissions: state.submissions,
      };
    }

    case "message": {
      const existingMessages = state.session.messages ?? [];
      const incomingMsg = entry.payload.message;
      const existingById = existingMessages.find((item) => item.id === incomingMsg.id);
      if (
        existingById?.clientMessageId
        && incomingMsg.clientMessageId
        && existingById.clientMessageId !== incomingMsg.clientMessageId
      ) {
        return "resync";
      }

      const { messages, merged, replacedIds } = upsertUserMessage(
        existingMessages,
        incomingMsg,
      );
      let nextSubmissions = state.submissions;
      const clientMessageId = merged.clientMessageId;
      if (clientMessageId) {
        const existingSub = state.submissions[clientMessageId];
        if (existingSub && isActiveSubmission(existingSub)) {
          nextSubmissions = {
            ...state.submissions,
            [clientMessageId]: toLandedFromMessage(existingSub, merged),
          };
        } else if (existingSub && existingSub.state === "landed") {
          const idUpdated = replacedIds.includes(existingSub.messageId);
          // Refine outcome ONLY when it was provisionally guessed from an echo
          // and canonical observation has now arrived; never overwrite an
          // authoritative owner outcome.
          const finalizeProvisionalOutcome = Boolean(existingSub.outcomeProvisional) && !merged.provisional;
          if (idUpdated || finalizeProvisionalOutcome) {
            const updated: LandedSubmission = {
              ...existingSub,
              messageId: idUpdated ? merged.id : existingSub.messageId,
              outcome: finalizeProvisionalOutcome
                ? (merged.placement === "mid_turn" ? "steered" : "started")
                : existingSub.outcome,
            };
            if (finalizeProvisionalOutcome) {
              delete updated.outcomeProvisional;
            }
            nextSubmissions = {
              ...state.submissions,
              [clientMessageId]: updated,
            };
          }
        }
      }

      return {
        cursor: nextCursor,
        session: {
          ...state.session,
          messages,
        },
        submissions: nextSubmissions,
      };
    }

    case "submission": {
      const incoming = snapshotNormalizedValue(entry.payload.submission);
      const rawInline = entry.payload.message;

      // Inline messages are strictly for atomic landed entries.
      if (rawInline !== undefined && incoming.state !== "landed") {
        return "resync";
      }

      let nextMessages = state.session.messages ?? [];
      let messagesChanged = false;
      let nextSubmissions = state.submissions;
      let inlineMerged: UserMessage | undefined;

      if (rawInline !== undefined && incoming.state === "landed") {
        const inlineMsg = snapshotNormalizedValue(rawInline);
        if (inlineMsg.id !== incoming.messageId) {
          return "resync";
        }
        if (inlineMsg.clientMessageId && inlineMsg.clientMessageId !== incoming.clientMessageId) {
          return "resync";
        }
        // Check existing row by id BEFORE enriching/merging to prevent claiming another send's message.
        const existingById = nextMessages.find((message) => message.id === inlineMsg.id);
        if (
          existingById?.clientMessageId
          && existingById.clientMessageId !== incoming.clientMessageId
        ) {
          return "resync";
        }

        const linkedInline: UserMessage = !inlineMsg.clientMessageId
          ? { ...inlineMsg, clientMessageId: incoming.clientMessageId }
          : inlineMsg;
        const upserted = upsertUserMessage(nextMessages, linkedInline);
        nextMessages = upserted.messages;
        inlineMerged = upserted.merged;
        messagesChanged = true;
        if (upserted.replacedIds.length > 0 && upserted.merged.clientMessageId) {
          const linked = nextSubmissions[upserted.merged.clientMessageId];
          if (linked && linked.state === "landed" && upserted.replacedIds.includes(linked.messageId)) {
            nextSubmissions = {
              ...nextSubmissions,
              [linked.clientMessageId]: { ...linked, messageId: upserted.merged.id },
            };
          }
        }
      }

      const existing = nextSubmissions[incoming.clientMessageId];
      if (!canTransitionSubmission(existing, incoming)) {
        return {
          cursor: nextCursor,
          session: messagesChanged ? { ...state.session, messages: nextMessages } : state.session,
          submissions: nextSubmissions,
        };
      }

      let resolved: Submission = incoming;
      if (incoming.state === "landed") {
        // Resolve receipt strictly through inline evidence or an observed row
        // matching incoming.messageId (never silently fall back to an unrelated
        // provisional echo when incoming.messageId has not been observed).
        let target: UserMessage | undefined = inlineMerged
          ?? nextMessages.find((message) => message.id === incoming.messageId);
        if (!target) {
          return "resync";
        }
        if (target.clientMessageId && target.clientMessageId !== incoming.clientMessageId) {
          return "resync";
        }
        if (!target.clientMessageId) {
          const upserted = upsertUserMessage(nextMessages, {
            ...target,
            clientMessageId: incoming.clientMessageId,
          });
          nextMessages = upserted.messages;
          target = upserted.merged;
          messagesChanged = true;
        }
        const landed: LandedSubmission = {
          ...incoming,
          messageId: target.id,
        };
        delete landed.outcomeProvisional;
        resolved = landed;
      } else if (isActiveSubmission(incoming)) {
        const sessionId = state.session.session.id;
        const matched = nextMessages.find(
          (message) =>
            message.sessionId === sessionId
            && message.clientMessageId === incoming.clientMessageId,
        );
        if (matched) {
          resolved = toLandedFromMessage(incoming, matched);
        }
      }

      return {
        cursor: nextCursor,
        session: messagesChanged ? { ...state.session, messages: nextMessages } : state.session,
        submissions: {
          ...nextSubmissions,
          [resolved.clientMessageId]: resolved,
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Derived views: timeline & held composer strip
// ---------------------------------------------------------------------------

/**
 * Derive the ordered conversation timeline:
 * - Each turn's observed user messages and agent blocks interleaved by `index`
 *   (with user messages ahead of blocks on a tie so turn-opening prompts always
 *   precede the turn's first agent block).
 * - Unattached user messages (`turnId: null` or unknown turn) placed by `at`
 *   while preserving stable arrival/parser order on timestamp ties.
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
      if (bucket) {
        bucket.push(message);
      } else {
        messagesByTurn.set(message.turnId, [message]);
      }
    } else {
      unattached.push(message);
    }
  }

  // Stable sort by timestamp only — preserves parser/arrival order on ties.
  unattached.sort((left, right) => left.at - right.at);
  let unattachedCursor = 0;
  const items: TimelineItem[] = [];

  for (const turn of turns) {
    while (
      unattachedCursor < unattached.length
      && unattached[unattachedCursor]!.at <= turn.startedAt
    ) {
      items.push({ kind: "message", message: unattached[unattachedCursor]! });
      unattachedCursor += 1;
    }

    const turnEntries: Array<
      | { order: number; tie: 0; seq: number; item: Extract<TimelineItem, { kind: "message" }> }
      | { order: number; tie: 1; seq: number; item: Extract<TimelineItem, { kind: "block" }> }
    > = [];

    const turnMessages = messagesByTurn.get(turn.id) ?? [];
    for (let i = 0; i < turnMessages.length; i += 1) {
      const message = turnMessages[i]!;
      turnEntries.push({
        order: message.index,
        tie: 0,
        seq: i,
        item: { kind: "message", message },
      });
    }

    for (let i = 0; i < turn.blocks.length; i += 1) {
      const blockState = turn.blocks[i]!;
      turnEntries.push({
        order: blockState.block.index,
        tie: 1,
        seq: i,
        item: { kind: "block", turnId: turn.id, block: blockState },
      });
    }

    turnEntries.sort((left, right) =>
      left.order - right.order || left.tie - right.tie || left.seq - right.seq,
    );

    for (const entry of turnEntries) {
      items.push(entry.item);
    }
  }

  while (unattachedCursor < unattached.length) {
    items.push({ kind: "message", message: unattached[unattachedCursor]! });
    unattachedCursor += 1;
  }

  const pending = Object.values(state.submissions)
    .filter(isPendingSubmission)
    .sort((left, right) => left.at - right.at);

  for (const submission of pending) {
    items.push({ kind: "submission", submission });
  }

  return items;
}

/**
 * Derive the composer strip: strictly `held` submissions, oldest first.
 * Dispatched, unconfirmed, landed, and cancelled submissions never appear here.
 */
export function deriveHeld(state: JournalState): HeldSubmission[] {
  return Object.values(state.submissions)
    .filter((submission): submission is HeldSubmission => submission.state === "held")
    .sort((left, right) => left.at - right.at);
}

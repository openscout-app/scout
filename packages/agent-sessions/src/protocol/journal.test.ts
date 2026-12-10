import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  createJournalState,
  deriveHeld,
  deriveTimeline,
  matchSubmissions,
  normalizeUserMessageWords,
  reduceJournal,
  type Submission,
  type UserMessage,
} from "./journal.js";
import type { Session } from "./primitives.js";

const SESSION: Session = {
  id: "sess-1",
  name: "Test session",
  adapterType: "codex",
  status: "active",
};

function sha256(text: string): string {
  return createHash("sha256").update(normalizeUserMessageWords(text)).digest("hex");
}

function makeSubmission(overrides: Partial<Submission> & { clientMessageId: string; text: string | null }): Submission {
  const { clientMessageId, text, ...rest } = overrides;
  return {
    clientMessageId,
    sessionId: SESSION.id,
    intent: "steer",
    state: "dispatched",
    text,
    textSha256: text ? sha256(text) : "",
    at: 1_000,
    ...rest,
  };
}

function makeUserMessage(overrides: Partial<UserMessage> & { id: string; text: string }): UserMessage {
  const { id, text, ...rest } = overrides;
  return {
    id,
    sessionId: SESSION.id,
    turnId: "turn-1",
    index: 0,
    at: 1_000,
    placement: "opens_turn",
    text,
    ...rest,
  };
}

describe("session journal reducer", () => {
  test("advances cursor, detects epoch change or sequence gap, and replays overlaps idempotently", () => {
    let state = createJournalState(SESSION);

    const step1 = reduceJournal(state, {
      cursor: { epoch: "ep-1", seq: 1 },
      kind: "event",
      capturedAt: 1_000,
      event: {
        event: "turn:start",
        sessionId: SESSION.id,
        turn: {
          id: "turn-1",
          sessionId: SESSION.id,
          status: "started",
          startedAt: new Date(1_000).toISOString(),
          blocks: [],
        },
      },
    });
    expect(step1).not.toBe("resync");
    state = step1 as typeof state;
    expect(state.cursor).toEqual({ epoch: "ep-1", seq: 1 });
    expect(state.session.turns).toHaveLength(1);

    const step2 = reduceJournal(state, {
      cursor: { epoch: "ep-1", seq: 2 },
      kind: "event",
      event: {
        event: "block:start",
        sessionId: SESSION.id,
        turnId: "turn-1",
        block: {
          id: "block-1",
          turnId: "turn-1",
          type: "text",
          status: "completed",
          index: 0,
          text: "Working on it",
        },
      },
    });
    expect(step2).not.toBe("resync");
    state = step2 as typeof state;
    expect(state.cursor).toEqual({ epoch: "ep-1", seq: 2 });

    // Replaying seq 1 and seq 2 must not duplicate turns/blocks or rewind cursor.
    const replay1 = reduceJournal(state, {
      cursor: { epoch: "ep-1", seq: 1 },
      kind: "event",
      capturedAt: 1_000,
      event: {
        event: "turn:start",
        sessionId: SESSION.id,
        turn: {
          id: "turn-1",
          sessionId: SESSION.id,
          status: "started",
          startedAt: new Date(1_000).toISOString(),
          blocks: [],
        },
      },
    });
    expect(replay1).not.toBe("resync");
    state = replay1 as typeof state;
    expect(state.cursor).toEqual({ epoch: "ep-1", seq: 2 });
    expect(state.session.turns).toHaveLength(1);
    expect(state.session.turns[0]?.blocks).toHaveLength(1);

    // Sequence gap triggers resync.
    expect(
      reduceJournal(state, {
        cursor: { epoch: "ep-1", seq: 4 },
        kind: "message",
        message: makeUserMessage({ id: "u-1", text: "Hello" }),
      }),
    ).toBe("resync");

    // Epoch mismatch triggers resync.
    expect(
      reduceJournal(state, {
        cursor: { epoch: "ep-2", seq: 1 },
        kind: "message",
        message: makeUserMessage({ id: "u-1", text: "Hello" }),
      }),
    ).toBe("resync");
  });

  test("interleaves user messages with blocks, separates held strip from in-thread pending, and clears body on land", () => {
    let state = createJournalState(SESSION);

    const apply = (entry: Parameters<typeof reduceJournal>[1]) => {
      const next = reduceJournal(state, entry);
      expect(next).not.toBe("resync");
      state = next as typeof state;
    };

    apply({
      cursor: { epoch: "ep-1", seq: 1 },
      kind: "event",
      capturedAt: 1_000,
      event: {
        event: "turn:start",
        sessionId: SESSION.id,
        turn: {
          id: "turn-1",
          sessionId: SESSION.id,
          status: "started",
          startedAt: new Date(1_000).toISOString(),
          blocks: [],
        },
      },
    });
    apply({
      cursor: { epoch: "ep-1", seq: 2 },
      kind: "event",
      capturedAt: 1_000,
      event: {
        event: "user:message",
        sessionId: SESSION.id,
        message: makeUserMessage({ id: "u-open", turnId: "turn-1", index: 0, at: 1_000, text: "Start task" }),
      },
    });
    apply({
      cursor: { epoch: "ep-1", seq: 3 },
      kind: "event",
      event: {
        event: "block:start",
        sessionId: SESSION.id,
        turnId: "turn-1",
        block: {
          id: "b-0",
          turnId: "turn-1",
          type: "text",
          status: "completed",
          index: 0,
          text: "Step one done",
        },
      },
    });
    apply({
      cursor: { epoch: "ep-1", seq: 4 },
      kind: "submission",
      submission: makeSubmission({
        clientMessageId: "cm-held",
        intent: "after_turn",
        state: "held",
        text: "Run tests after",
        at: 1_100,
      }),
    });
    apply({
      cursor: { epoch: "ep-1", seq: 5 },
      kind: "submission",
      submission: makeSubmission({
        clientMessageId: "cm-steer",
        intent: "steer",
        state: "dispatched",
        text: "Focus on edge cases",
        at: 1_200,
      }),
    });

    // Held lives strictly in deriveHeld; dispatched renders at the tail of deriveTimeline.
    expect(deriveHeld(state).map((s) => s.clientMessageId)).toEqual(["cm-held"]);
    expect(deriveTimeline(state).map((item) => {
      if (item.kind === "message") return `msg:${item.message.id}`;
      if (item.kind === "block") return `blk:${item.block.block.id}`;
      return `sub:${item.submission.clientMessageId}`;
    })).toEqual(["msg:u-open", "blk:b-0", "sub:cm-steer"]);
    expect(state.submissions["cm-steer"]?.text).toBe("Focus on edge cases");

    // When the ID-bearing user:message arrives, the submission lands, clears text, and leaves the tail.
    apply({
      cursor: { epoch: "ep-1", seq: 6 },
      kind: "event",
      capturedAt: 1_250,
      event: {
        event: "user:message",
        sessionId: SESSION.id,
        message: makeUserMessage({
          id: "u-steer",
          turnId: "turn-1",
          index: 1,
          at: 1_250,
          placement: "mid_turn",
          text: "Focus on edge cases",
          clientMessageId: "cm-steer",
        }),
      },
    });
    apply({
      cursor: { epoch: "ep-1", seq: 7 },
      kind: "event",
      event: {
        event: "block:start",
        sessionId: SESSION.id,
        turnId: "turn-1",
        block: {
          id: "b-1",
          turnId: "turn-1",
          type: "text",
          status: "completed",
          index: 1,
          text: "Checking edge cases now",
        },
      },
    });

    expect(state.submissions["cm-steer"]).toMatchObject({
      state: "landed",
      text: null,
      proof: "id",
      messageId: "u-steer",
      outcome: "steered",
    });
    expect(deriveTimeline(state).map((item) => {
      if (item.kind === "message") return `msg:${item.message.id}`;
      if (item.kind === "block") return `blk:${item.block.block.id}`;
      return `sub:${item.submission.clientMessageId}`;
    })).toEqual(["msg:u-open", "blk:b-0", "msg:u-steer", "blk:b-1"]);
  });

  test("matchSubmissions reconciles blind text submissions strictly after mark, oldest first", () => {
    const messages: UserMessage[] = [
      makeUserMessage({ id: "u-before", text: "Continue", at: 900, placement: "opens_turn" }),
      makeUserMessage({ id: "u-after-1", text: "  Continue\n  ", at: 1_100, placement: "mid_turn" }),
      makeUserMessage({ id: "u-after-2", text: "Continue", at: 1_200, placement: "opens_turn" }),
    ];

    const submissions: Submission[] = [
      makeSubmission({
        clientMessageId: "cm-older",
        text: "Continue",
        at: 1_000,
        mark: "u-before",
      }),
      makeSubmission({
        clientMessageId: "cm-newer",
        text: "Continue",
        at: 1_050,
        mark: "u-before",
      }),
      makeSubmission({
        clientMessageId: "cm-unmatched",
        text: "Never arrived",
        state: "unconfirmed",
        at: 1_150,
        mark: "u-after-1",
      }),
    ];

    const matched = matchSubmissions(submissions, messages, sha256);
    expect(matched[0]).toMatchObject({
      clientMessageId: "cm-older",
      state: "landed",
      text: null,
      proof: "text",
      messageId: "u-after-1",
      outcome: "steered",
    });
    expect(matched[1]).toMatchObject({
      clientMessageId: "cm-newer",
      state: "landed",
      text: null,
      proof: "text",
      messageId: "u-after-2",
      outcome: "started",
    });
    expect(matched[2]).toMatchObject({
      clientMessageId: "cm-unmatched",
      state: "unconfirmed",
      text: "Never arrived",
    });
  });
});

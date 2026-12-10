import { describe, expect, test } from "bun:test";

import {
  boundUserMessage,
  createJournalProjector,
  createJournalState,
  deriveHeld,
  deriveTimeline,
  reduceJournal,
  restoreJournalState,
  type JournalEntry,
  type JournalState,
  type UserMessage,
} from "./journal.js";
import { createHistorySessionSnapshot } from "../history.js";
import { MAX_SESSION_EVENT_UTF8_BYTES, utf8ByteLength } from "./normalizer.js";
import type { ActionBlock, QuestionBlock, Session, TextBlock } from "./primitives.js";
import { classifiedPrompt } from "./prompt-parts.js";

function makeSession(id = "sess-1"): Session {
  return {
    id,
    name: "Session 1",
    adapterType: "codex",
    status: "active",
  };
}

function applyAll(initial: JournalState, entries: readonly JournalEntry[]): JournalState {
  let state = initial;
  for (const entry of entries) {
    const next = reduceJournal(state, entry);
    expect(next).not.toBe("resync");
    state = next as JournalState;
  }
  return state;
}

describe("session journal reducer and derived views", () => {
  test("requires seq 1 on empty journal, returns resync on gaps/epoch shifts/fractional seq, and no-ops on overlap replay", () => {
    const empty = createJournalState(makeSession());

    expect(reduceJournal(empty, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 80 },
      at: 1000,
      payload: { kind: "turn", turnId: "t1", status: "streaming" },
    })).toBe("resync");

    const heldEntry: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 1 },
      at: 1000,
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "held", text: "ship it", at: 1000 },
      },
    };
    const dispatchedEntry: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 2 },
      at: 1001,
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "ship it", at: 1000 },
      },
    };
    const messageEntry: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 3 },
      at: 1002,
      payload: {
        kind: "message",
        message: { id: "m1", sessionId: "sess-1", turnId: "t1", index: 0, at: 1002, placement: "opens_turn", text: "ship it", clientMessageId: "c1" },
      },
    };

    const settled = applyAll(empty, [heldEntry, dispatchedEntry, messageEntry]);
    expect(settled.submissions.c1).toMatchObject({ state: "landed", text: null, messageId: "m1", proof: "id" });
    expect(deriveHeld(settled)).toEqual([]);

    // Replaying older entries returns exact state reference without rewinding.
    expect(reduceJournal(settled, heldEntry)).toBe(settled);
    expect(reduceJournal(settled, dispatchedEntry)).toBe(settled);

    const turnStart: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 4 },
      at: 2000,
      payload: { kind: "turn", turnId: "t1", status: "streaming" },
    };
    const turnEnd: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 5 },
      at: 2500,
      payload: { kind: "turn", turnId: "t1", status: "completed" },
    };
    const afterTurn = applyAll(settled, [turnStart, turnEnd]);
    expect(afterTurn.session.currentTurnId).toBeUndefined();
    expect(reduceJournal(afterTurn, turnStart)).toBe(afterTurn);

    // Gaps, epoch mismatches, and fractional sequence numbers request resync.
    expect(reduceJournal(afterTurn, { sessionId: "sess-1", cursor: { epoch: "e1", seq: 7 }, at: 2600, payload: { kind: "turn", turnId: "t2", status: "streaming" } })).toBe("resync");
    expect(reduceJournal(afterTurn, { sessionId: "sess-1", cursor: { epoch: "e2", seq: 1 }, at: 2600, payload: { kind: "turn", turnId: "t2", status: "streaming" } })).toBe("resync");
    expect(reduceJournal(afterTurn, { sessionId: "sess-1", cursor: { epoch: "e1", seq: 5.5 }, at: 2600, payload: { kind: "turn", turnId: "t2", status: "streaming" } })).toBe("resync");
  });

  test("reconstructs completed text, action output, and interactive milestones deterministically without deltas", () => {
    const textBlock: TextBlock = { id: "b1", turnId: "t1", type: "text", index: 0, status: "completed", text: "hello from settled block" };
    const pendingApproval: ActionBlock = {
      id: "b2",
      turnId: "t1",
      type: "action",
      index: 1,
      status: "streaming",
      action: { kind: "command", command: "bun test", status: "awaiting_approval", output: "" },
    };
    const completedAction: ActionBlock = {
      ...pendingApproval,
      status: "completed",
      action: { kind: "command", command: "bun test", status: "completed", output: "31 pass" },
    };
    const questionBlock: QuestionBlock = {
      id: "b3",
      turnId: "t1",
      type: "question",
      index: 2,
      status: "streaming",
      question: "Ship PR?",
      options: [{ label: "Yes" }, { label: "No" }],
      multiSelect: false,
      questionStatus: "awaiting_answer",
    };

    const midEntries: JournalEntry[] = [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1010, payload: { kind: "block", block: textBlock } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1020, payload: { kind: "block", block: pendingApproval } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 4 }, at: 1030, payload: { kind: "block", block: questionBlock } },
    ];
    const midTurn = applyAll(createJournalState(makeSession()), midEntries);
    expect(midTurn.session.turns[0]?.blocks.map((b) => b.status)).toEqual(["completed", "streaming", "streaming"]);

    const finalEntries: JournalEntry[] = [
      ...midEntries,
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 5 }, at: 1040, payload: { kind: "block", block: completedAction } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 6 }, at: 1050, payload: { kind: "turn", turnId: "t1", status: "completed" } },
    ];
    const runA = applyAll(createJournalState(makeSession()), finalEntries);
    const runB = applyAll(createJournalState(makeSession()), finalEntries);
    expect(runA).toEqual(runB);
    expect(runA.session.turns[0]).toMatchObject({ id: "t1", status: "completed", startedAt: 1000, endedAt: 1050 });
    const b1 = runA.session.turns[0]?.blocks[0]?.block;
    expect(b1?.type === "text" ? b1.text : "").toBe("hello from settled block");
    const b2 = runA.session.turns[0]?.blocks[1]?.block;
    expect(b2?.type === "action" ? b2.action.output : "").toBe("31 pass");
  });

  test("enforces session isolation across replay and restore, isolates caller mutations, and structurally shares turns", () => {
    const state = applyAll(createJournalState(makeSession("sess-a")), [
      { sessionId: "sess-a", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
    ]);

    expect(reduceJournal(state, {
      sessionId: "sess-b",
      cursor: { epoch: "e1", seq: 2 },
      at: 1005,
      payload: { kind: "message", message: { id: "m-foreign", sessionId: "sess-b", turnId: "t1", index: 0, at: 1005, placement: "opens_turn", text: "wrong", clientMessageId: "c1" } },
    })).toBe(state);

    expect(reduceJournal(state, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 2 },
      at: 1006,
      payload: { kind: "message", message: { id: "m-nested", sessionId: "sess-b", turnId: "t1", index: 0, at: 1006, placement: "opens_turn", text: "spoofed" } },
    })).toBe(state);

    const inputMsg: UserMessage = { id: "m1", sessionId: "sess-a", turnId: "t1", index: 0, at: 1010, placement: "opens_turn", text: "original" };
    const next = reduceJournal(state, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 2 },
      at: 1010,
      payload: { kind: "message", message: inputMsg },
    }) as JournalState;
    inputMsg.text = "mutated";
    expect(next.session.messages?.[0]?.text).toBe("original");
    expect(next.session.turns).toBe(state.session.turns);

    // Snapshot restore strips foreign session messages so later dispatch cannot land against session B.
    const restored = restoreJournalState({
      cursor: { epoch: "e1", seq: 2 },
      session: {
        session: makeSession("sess-a"),
        turns: [],
        messages: [
          { id: "m-foreign", sessionId: "sess-b", turnId: null, index: 0, at: 500, placement: "opens_turn", text: "leak", clientMessageId: "c-x" },
        ],
      },
      submissions: [],
    });
    expect(restored.session.messages).toEqual([]);
    const afterDispatch = reduceJournal(restored, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 3 },
      at: 600,
      payload: { kind: "submission", submission: { clientMessageId: "c-x", sessionId: "sess-a", intent: "steer", state: "dispatched", text: "real", at: 600 } },
    }) as JournalState;
    expect(afterDispatch.submissions["c-x"]?.state).toBe("dispatched");
  });

  test("restores atomic snapshots with pending submissions intact and validates landed targets", () => {
    const initial = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1010, payload: { kind: "submission", submission: { clientMessageId: "c-pending", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "focus on tests", at: 1010 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1020, payload: { kind: "submission", submission: { clientMessageId: "c-held", sessionId: "sess-1", intent: "after_turn", state: "held", text: "then push PR", at: 1020 } } },
    ]);

    const device2 = restoreJournalState({
      cursor: initial.cursor!,
      session: initial.session,
      submissions: Object.values(initial.submissions),
    });
    expect(deriveTimeline(device2)).toEqual([
      expect.objectContaining({ kind: "submission", submission: expect.objectContaining({ clientMessageId: "c-pending", text: "focus on tests" }) }),
    ]);
    expect(deriveHeld(device2)).toEqual([
      expect.objectContaining({ clientMessageId: "c-held", text: "then push PR" }),
    ]);

    // Landing without an observed target returns resync instead of vanishing the bubble.
    expect(reduceJournal(device2, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 4 },
      at: 1025,
      payload: { kind: "submission", submission: { clientMessageId: "c-pending", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "m-missing", outcome: "steered", proof: "text", at: 1010 } },
    })).toBe("resync");

    // Observed message at seq 4 followed by landed receipt at seq 5 replaces the pending bubble cleanly.
    const landed = applyAll(device2, [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 4 }, at: 1028, payload: { kind: "message", message: { id: "m-99", sessionId: "sess-1", turnId: "t1", index: 0, at: 1028, placement: "mid_turn", text: "focus on tests" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 5 }, at: 1030, payload: { kind: "submission", submission: { clientMessageId: "c-pending", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "m-99", outcome: "steered", proof: "text", at: 1010 } } },
    ]);
    expect(landed.submissions["c-pending"]).toMatchObject({ state: "landed", text: null, messageId: "m-99", proof: "text" });
    expect(deriveTimeline(landed)).toEqual([
      expect.objectContaining({ kind: "message", message: expect.objectContaining({ id: "m-99", clientMessageId: "c-pending" }) }),
    ]);

    // Restore rejects invalid seq or unresolved landed references.
    expect(() => restoreJournalState({ cursor: { epoch: "e1", seq: 1.5 }, session: { session: makeSession(), turns: [], messages: [] }, submissions: [] })).toThrow(RangeError);
    expect(() => restoreJournalState({
      cursor: { epoch: "e1", seq: 2 },
      session: { session: makeSession(), turns: [], messages: [] },
      submissions: [{ clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "missing", outcome: "started", proof: "text", at: 100 }],
    })).toThrow(RangeError);
  });

  test("enforces monotonic 5-state submission transitions, refusal guards, and clientMessageId immutability", () => {
    const entries: JournalEntry[] = [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "keep going", at: 1000 } } },
      // dispatched -> held without explicit refusal is ignored.
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1002, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "held", text: "edited", at: 1000 } } },
      // Proven pre-commit refusal returns dispatched -> held with draft intact.
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1005, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "held", text: "keep going", refusal: { code: "composer_dirty", reason: "Composer has unsent text", retry: "operator" }, at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 4 }, at: 1010, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "keep going", at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 5 }, at: 1015, payload: { kind: "message", message: { id: "m1", sessionId: "sess-1", turnId: "t1", index: 0, at: 1015, placement: "mid_turn", text: "keep going" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 6 }, at: 1020, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "m1", outcome: "steered", proof: "text", at: 1000 } } },
      // Late unconfirmed timeout MUST NOT reopen landed.
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 7 }, at: 1050, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "unconfirmed", text: "keep going", code: "timeout", reason: "RPC timed out", at: 1000 } } },
    ];

    const afterIgnored = applyAll(createJournalState(makeSession()), entries.slice(0, 2));
    expect(afterIgnored.submissions.c1?.state).toBe("dispatched");
    expect(deriveHeld(afterIgnored)).toEqual([]);

    const afterRefusal = applyAll(createJournalState(makeSession()), entries.slice(0, 3));
    expect(deriveHeld(afterRefusal)).toEqual([
      expect.objectContaining({ clientMessageId: "c1", text: "keep going", refusal: { code: "composer_dirty", reason: "Composer has unsent text", retry: "operator" } }),
    ]);

    const finalState = applyAll(createJournalState(makeSession()), entries);
    expect(finalState.submissions.c1).toMatchObject({ state: "landed", text: null, messageId: "m1", proof: "text" });

    // Conflicting clientMessageId on an already-bound message returns resync.
    expect(reduceJournal(finalState, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 8 },
      at: 1060,
      payload: { kind: "message", message: { id: "m1", sessionId: "sess-1", turnId: "t1", index: 0, at: 1060, placement: "mid_turn", text: "keep going", clientMessageId: "c-other" } },
    })).toBe("resync");

    // Unconfirmed cannot transition back to held or dispatched.
    const unconfirmed = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 2000, payload: { kind: "submission", submission: { clientMessageId: "c2", sessionId: "sess-1", intent: "steer", state: "unconfirmed", text: "maybe sent", at: 2000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 2010, payload: { kind: "submission", submission: { clientMessageId: "c2", sessionId: "sess-1", intent: "steer", state: "held", text: "maybe sent", at: 2000 } } },
    ]);
    expect(unconfirmed.submissions.c2?.state).toBe("unconfirmed");
    expect(deriveHeld(unconfirmed)).toEqual([]);
  });

  test("preserves clientMessageId when a later same-id refresh omits it and handles late dispatch receipt", () => {
    const state = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 2000, payload: { kind: "message", message: { id: "msg_2", sessionId: "sess-1", turnId: "t1", index: 0, at: 2000, placement: "opens_turn", text: "second", clientMessageId: "c2" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 2005, payload: { kind: "message", message: { id: "msg_2", sessionId: "sess-1", turnId: "t1", index: 0, at: 2005, placement: "opens_turn", text: "second" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 2010, payload: { kind: "submission", submission: { clientMessageId: "c2", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "second", at: 2000 } } },
    ]);
    expect(state.session.messages?.[0]?.clientMessageId).toBe("c2");
    expect(state.submissions.c2).toMatchObject({ state: "landed", messageId: "msg_2", proof: "id", text: null });
  });

  test("interleaves turn messages and blocks deterministically and preserves arrival order for same-ms unattached messages", () => {
    const state = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "message", message: { id: "user:90", sessionId: "sess-1", turnId: null, index: 0, at: 1000, placement: "opens_turn", text: "first unattached" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1000, payload: { kind: "message", message: { id: "user:100", sessionId: "sess-1", turnId: null, index: 0, at: 1000, placement: "opens_turn", text: "second unattached" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 4 }, at: 1001, payload: { kind: "message", message: { id: "m-open", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "turn opener" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 5 }, at: 1002, payload: { kind: "block", block: { id: "b0", turnId: "t1", type: "text", index: 0, status: "completed", text: "first reply" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 6 }, at: 1003, payload: { kind: "message", message: { id: "m-steer", sessionId: "sess-1", turnId: "t1", index: 1, at: 1003, placement: "mid_turn", text: "mid-turn steer" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 7 }, at: 1004, payload: { kind: "block", block: { id: "b1", turnId: "t1", type: "text", index: 1, status: "completed", text: "second reply" } } },
    ]);

    const labels = deriveTimeline(state).map((item) => {
      if (item.kind === "message") return `user:${item.message.text}`;
      if (item.kind === "block") return `block:${item.block.block.id}`;
      return `sub:${item.submission.clientMessageId}`;
    });
    expect(labels).toEqual([
      "user:first unattached",
      "user:second unattached",
      "user:turn opener",
      "block:b0",
      "user:mid-turn steer",
      "block:b1",
    ]);
  });

  test("boundUserMessage avoids 3x text duplication, enforces SCO-042-C009 64 KiB budget, and throws on impossible envelopes", () => {
    const prompt24k = "a".repeat(24_000);
    const plain = boundUserMessage({
      id: "user:0",
      sessionId: "sess-1",
      turnId: "t1",
      index: 0,
      at: 1000,
      placement: "opens_turn",
      text: prompt24k,
      prompt: classifiedPrompt([{ kind: "words", text: prompt24k }]),
    });
    expect(plain.prompt).toBeUndefined();
    expect(plain.truncation).toBeUndefined();
    expect(utf8ByteLength(JSON.stringify({ event: "user:message", sessionId: "sess-1", message: plain }))).toBeLessThan(30_000);

    const withContext = boundUserMessage({
      id: "user:1",
      sessionId: "sess-1",
      turnId: "t1",
      index: 0,
      at: 1000,
      placement: "opens_turn",
      text: prompt24k,
      prompt: classifiedPrompt([
        { kind: "context", name: "system-reminder", label: "Reminder", text: "x".repeat(5000) },
        { kind: "words", text: prompt24k },
      ]),
    });
    expect(withContext.text).toBe(prompt24k);
    expect(withContext.prompt?.parts[0]?.kind).toBe("context");
    expect(utf8ByteLength(JSON.stringify({ event: "user:message", sessionId: "sess-1", message: withContext }))).toBeLessThanOrEqual(MAX_SESSION_EVENT_UTF8_BYTES);

    const huge = boundUserMessage({
      id: "user:2",
      sessionId: "sess-1",
      turnId: "t1",
      index: 0,
      at: 1000,
      placement: "opens_turn",
      text: "hello 🌍 ".repeat(10_000),
    });
    expect(huge.truncation?.omittedBytes).toBeGreaterThan(0);
    expect(utf8ByteLength(JSON.stringify({ event: "user:message", sessionId: "sess-1", message: huge }))).toBeLessThanOrEqual(MAX_SESSION_EVENT_UTF8_BYTES);

    expect(() => boundUserMessage({
      id: "x".repeat(MAX_SESSION_EVENT_UTF8_BYTES),
      sessionId: "sess-1",
      turnId: "t1",
      index: 0,
      at: 1000,
      placement: "opens_turn",
      text: "hi",
    })).toThrow(RangeError);
  });

  test("createJournalProjector bridges live streaming deltas, approvals, questions, and mid-turn snapshots to exact settled replay", () => {
    const session = makeSession();
    const projector = createJournalProjector(session, "e1");
    const journal: JournalEntry[] = [];
    const push = (entry: JournalEntry | null) => {
      if (entry) journal.push(entry);
    };

    // Pending submission + opening user message + streaming text deltas + command approval/output + question.
    push(projector.recordSubmission({
      clientMessageId: "c1",
      sessionId: "sess-1",
      intent: "steer",
      state: "dispatched",
      text: "run tests",
      at: 1000,
    }, 1000));
    push(projector.ingest({
      event: "turn:start",
      sessionId: "sess-1",
      turn: { id: "t1", sessionId: "sess-1", status: "started", startedAt: new Date(1001).toISOString(), blocks: [] },
    }, 1001));
    push(projector.ingest({
      event: "user:message",
      sessionId: "sess-1",
      message: { id: "m1", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "run tests", clientMessageId: "c1" },
    }, 1001));
    // Streaming text block: start + 2 deltas emit ZERO journal entries; block:end emits ONE complete block.
    expect(projector.ingest({
      event: "block:start",
      sessionId: "sess-1",
      turnId: "t1",
      block: { id: "b0", turnId: "t1", type: "text", index: 0, status: "streaming", text: "" },
    }, 1002)).toBeNull();
    expect(projector.ingest({ event: "block:delta", sessionId: "sess-1", turnId: "t1", blockId: "b0", text: "Running " }, 1003)).toBeNull();

    // Take a mid-stream snapshot while b0 is halfway through deltas and a second submission is held!
    push(projector.recordSubmission({
      clientMessageId: "c2",
      sessionId: "sess-1",
      intent: "after_turn",
      state: "held",
      text: "then commit",
      at: 1004,
    }, 1004));
    const midSnapshot = projector.snapshot();
    const midStreamBlock = midSnapshot.session.turns[0]?.blocks[0]?.block;
    expect(midStreamBlock?.type === "text" ? midStreamBlock.text : "").toBe("Running ");
    const seqAtSnapshot = midSnapshot.cursor.seq;

    // Finish streaming b0 + action approval/output + turn end.
    expect(projector.ingest({ event: "block:delta", sessionId: "sess-1", turnId: "t1", blockId: "b0", text: "now." }, 1005)).toBeNull();
    push(projector.ingest({ event: "block:end", sessionId: "sess-1", turnId: "t1", blockId: "b0", status: "completed" }, 1006));
    expect(projector.ingest({
      event: "block:start",
      sessionId: "sess-1",
      turnId: "t1",
      block: { id: "b1", turnId: "t1", type: "action", index: 1, status: "streaming", action: { kind: "command", command: "bun test", status: "running", output: "" } },
    }, 1007)).toBeNull();
    push(projector.ingest({
      event: "block:action:approval",
      sessionId: "sess-1",
      turnId: "t1",
      blockId: "b1",
      approval: { version: 1, description: "Run unit tests", risk: "low" },
    }, 1008));
    expect(projector.ingest({ event: "block:action:output", sessionId: "sess-1", turnId: "t1", blockId: "b1", output: "29 pass\n" }, 1009)).toBeNull();
    expect(projector.ingest({ event: "block:action:status", sessionId: "sess-1", turnId: "t1", blockId: "b1", status: "completed" }, 1010)).toBeNull();
    push(projector.ingest({ event: "block:end", sessionId: "sess-1", turnId: "t1", blockId: "b1", status: "completed" }, 1011));
    push(projector.ingest({ event: "turn:end", sessionId: "sess-1", turnId: "t1", status: "completed" }, 1012));

    // Sequences are strictly consecutive 1..N (deltas consumed zero sequence numbers).
    expect(journal.map((e) => e.cursor.seq)).toEqual(journal.map((_, i) => i + 1));

    // Full settled replay from empty state matches liveSession byte-for-byte.
    const fromScratch = applyAll(createJournalState(session), journal);
    expect(fromScratch.session).toEqual(projector.liveSession);
    expect(fromScratch.submissions).toEqual(projector.state.submissions);

    // Mid-stream snapshot restore + tail replay converges to the exact same final state!
    const fromMidSnapshot = applyAll(
      restoreJournalState(midSnapshot),
      journal.filter((entry) => entry.cursor.seq > seqAtSnapshot),
    );
    expect(fromMidSnapshot).toEqual(fromScratch);
    expect(deriveHeld(fromMidSnapshot)).toEqual([
      expect.objectContaining({ clientMessageId: "c2", text: "then commit" }),
    ]);
  });

  test("projects real Claude, Codex, and Pi history snapshots into settled journals with exact state equivalence", () => {
    const cases = [
      {
        path: "/Users/guest/.claude/projects/-Users-guest-app/s1.jsonl",
        content: [
          JSON.stringify({ type: "user", uuid: "cl-1", timestamp: "2026-06-02T15:00:00.000Z", message: { role: "user", content: "Check auth" } }),
          JSON.stringify({ type: "assistant", timestamp: "2026-06-02T15:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Reading auth.ts" }] } }),
        ].join("\n"),
      },
      {
        path: "/Users/guest/.codex/sessions/2026/06/02/rollout-2026-06-02-eq.jsonl",
        content: [
          JSON.stringify({ timestamp: "2026-06-02T15:10:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "cx-1" } }),
          JSON.stringify({ timestamp: "2026-06-02T15:10:01.000Z", type: "response_item", payload: { type: "message", role: "user", id: "cx-u1", content: [{ type: "input_text", text: "Ship fix" }] } }),
          JSON.stringify({ timestamp: "2026-06-02T15:10:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "Done." } }),
          JSON.stringify({ timestamp: "2026-06-02T15:10:03.000Z", type: "event_msg", payload: { type: "task_complete", completed_at: 1780413003 } }),
        ].join("\n"),
      },
      {
        path: "/Users/guest/pi-sessions/pi-eq.jsonl",
        adapterType: "pi",
        content: [
          JSON.stringify({ type: "session", id: "pi-eq", timestamp: "2026-06-02T15:20:00.000Z", cwd: "/tmp/app" }),
          JSON.stringify({ type: "message", id: "pi-u1", timestamp: "2026-06-02T15:20:01.000Z", message: { role: "user", content: [{ type: "text", text: "Review PR" }] } }),
          JSON.stringify({ type: "message", timestamp: "2026-06-02T15:20:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Clean." }] } }),
        ].join("\n"),
      },
    ];

    for (const fixture of cases) {
      const history = createHistorySessionSnapshot(fixture);
      const projector = createJournalProjector(history.snapshot.session, "e-history");
      const entries: JournalEntry[] = [];
      for (const item of history.events) {
        const emitted = projector.ingest(item.event, item.capturedAt);
        if (emitted) entries.push(emitted);
      }
      const replayed = applyAll(createJournalState(history.snapshot.session), entries);
      expect(replayed.session).toEqual(history.snapshot);
    }
  });
});

import { describe, expect, test } from "bun:test";

import {
  boundUserMessage,
  createJournalState,
  deriveHeld,
  deriveTimeline,
  reduceJournal,
  restoreJournalState,
  type JournalEntry,
  type JournalState,
  type Submission,
  type UserMessage,
} from "./journal.js";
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
  test("requires seq 1 on unsnapshotted journal, returns resync on gaps or epoch shifts, and no-ops on overlap replay", () => {
    const empty = createJournalState(makeSession());

    // Empty unsnapshotted journal rejects seq > 1.
    expect(reduceJournal(empty, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 80 },
      at: 1000,
      payload: { kind: "turn", turnId: "t1", status: "streaming" },
    })).toBe("resync");

    // Reproduces Astra #1: held@1 -> dispatched@2 -> landed@3, then replaying held@1 must NOT rewind.
    const heldEntry: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 1 },
      at: 1000,
      payload: {
        kind: "submission",
        submission: {
          clientMessageId: "c1",
          sessionId: "sess-1",
          intent: "steer",
          state: "held",
          text: "ship it",
          at: 1000,
        },
      },
    };
    const dispatchedEntry: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 2 },
      at: 1001,
      payload: {
        kind: "submission",
        submission: {
          clientMessageId: "c1",
          sessionId: "sess-1",
          intent: "steer",
          state: "dispatched",
          text: "ship it",
          at: 1000,
        },
      },
    };
    const landedEntry: JournalEntry = {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 3 },
      at: 1002,
      payload: {
        kind: "message",
        message: {
          id: "m1",
          sessionId: "sess-1",
          turnId: "t1",
          index: 0,
          at: 1002,
          placement: "opens_turn",
          text: "ship it",
          clientMessageId: "c1",
        },
      },
    };

    const settled = applyAll(empty, [heldEntry, dispatchedEntry, landedEntry]);
    expect(settled.submissions.c1?.state).toBe("landed");
    expect(settled.submissions.c1?.text).toBeNull();
    expect(deriveHeld(settled)).toEqual([]);

    // Replaying the old prefix (seq 1, seq 2) returns exact existing state unchanged.
    const afterReplay1 = reduceJournal(settled, heldEntry);
    expect(afterReplay1).toBe(settled);
    const afterReplay2 = reduceJournal(settled, dispatchedEntry);
    expect(afterReplay2).toBe(settled);
    expect(deriveHeld(settled)).toEqual([]);

    // Replaying turn:start after turn:end also does not rewind currentTurnId.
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
    expect(afterTurn.session.turns[0]?.status).toBe("completed");
    expect(reduceJournal(afterTurn, turnStart)).toBe(afterTurn);

    // Gap or epoch change triggers resync.
    expect(reduceJournal(afterTurn, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 7 },
      at: 2600,
      payload: { kind: "turn", turnId: "t2", status: "streaming" },
    })).toBe("resync");
    expect(reduceJournal(afterTurn, {
      sessionId: "sess-1",
      cursor: { epoch: "e2", seq: 1 },
      at: 2600,
      payload: { kind: "turn", turnId: "t2", status: "streaming" },
    })).toBe("resync");
  });

  test("reconstructs completed text, action output, and interactive milestones deterministically without deltas", () => {
    const textBlock: TextBlock = {
      id: "b1",
      turnId: "t1",
      type: "text",
      index: 0,
      status: "completed",
      text: "hello from settled block",
    };
    const pendingApproval: ActionBlock = {
      id: "b2",
      turnId: "t1",
      type: "action",
      index: 1,
      status: "streaming",
      action: {
        kind: "command",
        command: "bun test",
        status: "awaiting_approval",
        output: "",
      },
    };
    const completedAction: ActionBlock = {
      ...pendingApproval,
      status: "completed",
      action: {
        kind: "command",
        command: "bun test",
        status: "completed",
        output: "26 pass",
      },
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

    const entries: JournalEntry[] = [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1010, payload: { kind: "block", block: textBlock } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1020, payload: { kind: "block", block: pendingApproval } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 4 }, at: 1030, payload: { kind: "block", block: questionBlock } },
    ];

    const midTurn = applyAll(createJournalState(makeSession()), entries);
    expect(midTurn.session.turns[0]?.blocks.map((b) => b.status)).toEqual(["completed", "streaming", "streaming"]);

    const finalEntries: JournalEntry[] = [
      ...entries,
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 5 }, at: 1040, payload: { kind: "block", block: completedAction } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 6 }, at: 1050, payload: { kind: "turn", turnId: "t1", status: "completed" } },
    ];

    const runA = applyAll(createJournalState(makeSession()), finalEntries);
    const runB = applyAll(createJournalState(makeSession()), finalEntries);
    expect(runA).toEqual(runB);
    expect(runA.session.turns[0]).toMatchObject({
      id: "t1",
      status: "completed",
      startedAt: 1000,
      endedAt: 1050,
    });
    const b1 = runA.session.turns[0]?.blocks[0]?.block;
    expect(b1?.type === "text" ? b1.text : "").toBe("hello from settled block");
    const b2 = runA.session.turns[0]?.blocks[1]?.block;
    expect(b2?.type === "action" ? b2.action.output : "").toBe("26 pass");
  });

  test("enforces session isolation at ingress and isolates caller mutations", () => {
    const state = applyAll(createJournalState(makeSession("sess-a")), [
      { sessionId: "sess-a", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
    ]);

    // Foreign session entry is ignored without advancing cursor.
    const foreign = reduceJournal(state, {
      sessionId: "sess-b",
      cursor: { epoch: "e1", seq: 2 },
      at: 1005,
      payload: {
        kind: "message",
        message: {
          id: "m-foreign",
          sessionId: "sess-b",
          turnId: "t1",
          index: 0,
          at: 1005,
          placement: "opens_turn",
          text: "wrong session",
          clientMessageId: "c1",
        },
      },
    });
    expect(foreign).toBe(state);

    // Mismatched nested message sessionId is also ignored.
    const nestedMismatch = reduceJournal(state, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 2 },
      at: 1006,
      payload: {
        kind: "message",
        message: {
          id: "m-nested",
          sessionId: "sess-b",
          turnId: "t1",
          index: 0,
          at: 1006,
          placement: "opens_turn",
          text: "spoofed",
        },
      },
    });
    expect(nestedMismatch).toBe(state);

    // Caller mutation after reduceJournal does not mutate stored JournalState.
    const inputMsg: UserMessage = {
      id: "m1",
      sessionId: "sess-a",
      turnId: "t1",
      index: 0,
      at: 1010,
      placement: "opens_turn",
      text: "original",
    };
    const next = reduceJournal(state, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 2 },
      at: 1010,
      payload: { kind: "message", message: inputMsg },
    }) as JournalState;
    inputMsg.text = "mutated-by-caller";
    expect(next.session.messages?.[0]?.text).toBe("original");
    // Structural sharing: unaffected turns array is kept by reference.
    expect(next.session.turns).toBe(state.session.turns);
  });

  test("restores atomic snapshots with pending submissions intact for second devices", () => {
    const initial = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1010,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c-pending",
            sessionId: "sess-1",
            intent: "steer",
            state: "dispatched",
            text: "focus on tests",
            at: 1010,
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 1020,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c-held",
            sessionId: "sess-1",
            intent: "after_turn",
            state: "held",
            text: "then push PR",
            at: 1020,
          },
        },
      },
    ]);

    // Second device hydrates from atomic snapshot at cursor seq 3.
    const device2 = restoreJournalState({
      cursor: initial.cursor!,
      session: initial.session,
      submissions: Object.values(initial.submissions),
    });

    expect(deriveTimeline(device2)).toEqual([
      expect.objectContaining({
        kind: "submission",
        submission: expect.objectContaining({ clientMessageId: "c-pending", text: "focus on tests" }),
      }),
    ]);
    expect(deriveHeld(device2)).toEqual([
      expect.objectContaining({ clientMessageId: "c-held", text: "then push PR" }),
    ]);

    // Subsequent observed message + landed entry on device 2 replaces the pending bubble cleanly.
    const landed = applyAll(device2, [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 4 },
        at: 1028,
        payload: {
          kind: "message",
          message: {
            id: "m-99",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 1028,
            placement: "mid_turn",
            text: "focus on tests",
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 5 },
        at: 1030,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c-pending",
            sessionId: "sess-1",
            intent: "steer",
            state: "landed",
            text: null,
            messageId: "m-99",
            outcome: "steered",
            proof: "text",
            at: 1010,
          },
        },
      },
    ]);
    expect(landed.submissions["c-pending"]?.state).toBe("landed");
    expect(landed.submissions["c-pending"]?.text).toBeNull();
    expect(deriveTimeline(landed)).toEqual([
      expect.objectContaining({
        kind: "message",
        message: expect.objectContaining({ id: "m-99", text: "focus on tests" }),
      }),
    ]);
  });

  test("enforces monotonic submission transitions and preserves drafts on pre-commit refusal", () => {
    const entries: JournalEntry[] = [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c1",
            sessionId: "sess-1",
            intent: "steer",
            state: "dispatched",
            text: "keep going",
            at: 1000,
          },
        },
      },
      // Proven pre-commit refusal returns dispatched -> held with refusal reason and text intact.
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1005,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c1",
            sessionId: "sess-1",
            intent: "steer",
            state: "held",
            text: "keep going",
            refusal: { code: "composer_dirty", reason: "Composer has unsent text", retry: "operator" },
            at: 1000,
          },
        },
      },
      // Retry dispatches again and lands.
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 1010,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c1",
            sessionId: "sess-1",
            intent: "steer",
            state: "dispatched",
            text: "keep going",
            at: 1000,
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 4 },
        at: 1020,
        payload: {
          kind: "submission",
          message: {
            id: "m1",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 1020,
            placement: "mid_turn",
            text: "keep going",
          },
          submission: {
            clientMessageId: "c1",
            sessionId: "sess-1",
            intent: "steer",
            state: "landed",
            text: null,
            messageId: "m1",
            outcome: "steered",
            proof: "text",
            at: 1000,
          },
        },
      },
      // Late unconfirmed timeout callback at seq 5 MUST NOT reopen landed submission.
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 5 },
        at: 1050,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c1",
            sessionId: "sess-1",
            intent: "steer",
            state: "unconfirmed",
            text: "keep going",
            code: "timeout",
            reason: "RPC timed out",
            at: 1000,
          },
        },
      },
    ];

    const afterRefusal = applyAll(createJournalState(makeSession()), entries.slice(0, 2));
    expect(deriveHeld(afterRefusal)).toEqual([
      expect.objectContaining({
        clientMessageId: "c1",
        text: "keep going",
        refusal: { code: "composer_dirty", reason: "Composer has unsent text", retry: "operator" },
      }),
    ]);

    const finalState = applyAll(createJournalState(makeSession()), entries);
    expect(finalState.cursor?.seq).toBe(5);
    expect(finalState.submissions.c1).toMatchObject({
      state: "landed",
      text: null,
      messageId: "m1",
      proof: "text",
    });

    // Unconfirmed cannot transition back to held or dispatched, only landed or cancelled.
    const unconfirmed = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 2000,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c2",
            sessionId: "sess-1",
            intent: "steer",
            state: "unconfirmed",
            text: "maybe sent",
            at: 2000,
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 2010,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c2",
            sessionId: "sess-1",
            intent: "steer",
            state: "held",
            text: "maybe sent",
            at: 2000,
          },
        },
      },
    ]);
    expect(unconfirmed.submissions.c2?.state).toBe("unconfirmed");
    expect(deriveHeld(unconfirmed)).toEqual([]);
  });

  test("joins owned echoes and transcript observations by id or clientMessageId without losing correlation", () => {
    // Case A: echo with temporary id + clientMessageId -> canonical transcript id with same clientMessageId.
    const stateA = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c1",
            sessionId: "sess-1",
            intent: "steer",
            state: "dispatched",
            text: "hello",
            at: 1000,
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1005,
        payload: {
          kind: "message",
          message: {
            id: "echo:c1",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 1005,
            placement: "opens_turn",
            text: "hello",
            clientMessageId: "c1",
            provisional: true,
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 1010,
        payload: {
          kind: "message",
          message: {
            id: "msg_canonical_1",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 1010,
            placement: "opens_turn",
            text: "hello",
            clientMessageId: "c1",
          },
        },
      },
    ]);
    expect(stateA.session.messages).toHaveLength(1);
    expect(stateA.session.messages?.[0]?.id).toBe("msg_canonical_1");
    expect(stateA.submissions.c1).toMatchObject({
      state: "landed",
      messageId: "msg_canonical_1",
      proof: "id",
    });

    // Case B: echo with clientMessageId -> same-id transcript read without clientMessageId -> late dispatch receipt.
    const stateB = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 2000,
        payload: {
          kind: "message",
          message: {
            id: "msg_2",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 2000,
            placement: "opens_turn",
            text: "second",
            clientMessageId: "c2",
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 2005,
        payload: {
          kind: "message",
          message: {
            id: "msg_2",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 2005,
            placement: "opens_turn",
            text: "second",
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 2010,
        payload: {
          kind: "submission",
          submission: {
            clientMessageId: "c2",
            sessionId: "sess-1",
            intent: "steer",
            state: "dispatched",
            text: "second",
            at: 2000,
          },
        },
      },
    ]);
    expect(stateB.session.messages?.[0]?.clientMessageId).toBe("c2");
    expect(stateB.submissions.c2).toMatchObject({
      state: "landed",
      messageId: "msg_2",
      proof: "id",
      text: null,
    });
  });

  test("interleaves turn messages and blocks deterministically and preserves arrival order for same-ms unattached messages", () => {
    const state = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: {
          kind: "message",
          message: {
            id: "user:90",
            sessionId: "sess-1",
            turnId: null,
            index: 0,
            at: 1000,
            placement: "opens_turn",
            text: "first unattached",
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1000,
        payload: {
          kind: "message",
          message: {
            id: "user:100",
            sessionId: "sess-1",
            turnId: null,
            index: 0,
            at: 1000,
            placement: "opens_turn",
            text: "second unattached",
          },
        },
      },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1000, payload: { kind: "turn", turnId: "t1", status: "streaming" } },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 4 },
        at: 1001,
        payload: {
          kind: "message",
          message: {
            id: "m-open",
            sessionId: "sess-1",
            turnId: "t1",
            index: 0,
            at: 1001,
            placement: "opens_turn",
            text: "turn opener",
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 5 },
        at: 1002,
        payload: {
          kind: "block",
          block: { id: "b0", turnId: "t1", type: "text", index: 0, status: "completed", text: "first reply" },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 6 },
        at: 1003,
        payload: {
          kind: "message",
          message: {
            id: "m-steer",
            sessionId: "sess-1",
            turnId: "t1",
            index: 1,
            at: 1003,
            placement: "mid_turn",
            text: "mid-turn steer",
          },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 7 },
        at: 1004,
        payload: {
          kind: "block",
          block: { id: "b1", turnId: "t1", type: "text", index: 1, status: "completed", text: "second reply" },
        },
      },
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

  test("boundUserMessage avoids 3x text duplication and enforces SCO-042-C009 64 KiB wire budget", () => {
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
    expect(plain.text).toBe(prompt24k);
    const plainEvent = { event: "user:message" as const, sessionId: "sess-1", message: plain };
    expect(utf8ByteLength(JSON.stringify(plainEvent))).toBeLessThan(30_000);
    expect(utf8ByteLength(JSON.stringify(plainEvent))).toBeLessThanOrEqual(MAX_SESSION_EVENT_UTF8_BYTES);

    // 24k prompt with context part keeps full 24k text + compact context metadata under 64 KiB.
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
    const withContextEvent = { event: "user:message" as const, sessionId: "sess-1", message: withContext };
    expect(utf8ByteLength(JSON.stringify(withContextEvent))).toBeLessThanOrEqual(MAX_SESSION_EVENT_UTF8_BYTES);

    // 100k oversized prompt truncates cleanly under MAX_SESSION_EVENT_UTF8_BYTES with truncation metadata.
    const huge = boundUserMessage({
      id: "user:2",
      sessionId: "sess-1",
      turnId: "t1",
      index: 0,
      at: 1000,
      placement: "opens_turn",
      text: "hello 🌍 ".repeat(10_000),
    });
    expect(huge.truncation).toBeDefined();
    expect(huge.truncation!.omittedBytes).toBeGreaterThan(0);
    const hugeEvent = { event: "user:message" as const, sessionId: "sess-1", message: huge };
    expect(utf8ByteLength(JSON.stringify(hugeEvent))).toBeLessThanOrEqual(MAX_SESSION_EVENT_UTF8_BYTES);

    // Impossible envelope (oversized id) throws explicitly instead of returning an oversized event.
    expect(() =>
      boundUserMessage({
        id: "x".repeat(MAX_SESSION_EVENT_UTF8_BYTES),
        sessionId: "sess-1",
        turnId: "t1",
        index: 0,
        at: 1000,
        placement: "opens_turn",
        text: "hi",
      }),
    ).toThrow(RangeError);
  });

  test("coalesces echo + transcript + enriched rows, enforces snapshot session isolation, guards refusal/refinement, and rejects fractional seq", () => {
    // 1. dispatched(c) -> echo(E, c) -> transcript(T, no c) -> enriched(T, c) coalesces to one row T:c and repoints receipt.
    const coalesced = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: {
          kind: "submission",
          submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1001,
        payload: {
          kind: "message",
          message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 1002,
        payload: {
          kind: "message",
          message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go" },
        },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 4 },
        at: 1003,
        payload: {
          kind: "message",
          message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1003, placement: "mid_turn", text: "go", clientMessageId: "c1" },
        },
      },
    ]);
    expect(coalesced.session.messages).toHaveLength(1);
    expect(coalesced.session.messages?.[0]).toMatchObject({ id: "T", clientMessageId: "c1", placement: "mid_turn" });
    expect(coalesced.submissions.c1).toMatchObject({ state: "landed", messageId: "T", proof: "id" });

    // Authoritative owner landed receipt refines outcome/messageId without reopening terminal state,
    // and a late provisional echo after snapshot restore MUST NOT downgrade T back to E or overwrite outcome.
    const refined = reduceJournal(coalesced, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 5 },
      at: 1004,
      payload: {
        kind: "submission",
        submission: {
          clientMessageId: "c1",
          sessionId: "sess-1",
          intent: "steer",
          state: "landed",
          text: null,
          messageId: "T",
          outcome: "steered",
          proof: "id",
          at: 1000,
        },
      },
    }) as JournalState;
    expect(refined.submissions.c1).toMatchObject({ state: "landed", outcome: "steered", text: null });

    const afterRestoreLateEcho = applyAll(
      restoreJournalState({
        cursor: refined.cursor!,
        session: refined.session,
        submissions: Object.values(refined.submissions),
      }),
      [
        {
          sessionId: "sess-1",
          cursor: { epoch: "e1", seq: 6 },
          at: 1005,
          payload: {
            kind: "message",
            message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true },
          },
        },
        {
          sessionId: "sess-1",
          cursor: { epoch: "e1", seq: 7 },
          at: 1006,
          payload: {
            kind: "message",
            message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go" },
          },
        },
      ],
    );
    expect(afterRestoreLateEcho.session.messages).toHaveLength(1);
    expect(afterRestoreLateEcho.session.messages?.[0]).toMatchObject({ id: "T", clientMessageId: "c1" });
    expect(afterRestoreLateEcho.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "steered" });

    // Unresolved landed.messageId (without prior or inline message) triggers resync instead of vanishing bubble.
    const pendingState = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: {
          kind: "submission",
          submission: { clientMessageId: "c-miss", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "must not vanish", at: 1000 },
        },
      },
    ]);
    expect(reduceJournal(pendingState, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 2 },
      at: 1001,
      payload: {
        kind: "submission",
        submission: {
          clientMessageId: "c-miss",
          sessionId: "sess-1",
          intent: "steer",
          state: "landed",
          text: null,
          messageId: "missing-msg",
          outcome: "steered",
          proof: "text",
          at: 1000,
        },
      },
    })).toBe("resync");

    // Snapshot restore remaps coalesced message IDs on landed submissions and rejects unresolved references.
    const remappedRestore = restoreJournalState({
      cursor: { epoch: "e1", seq: 4 },
      session: {
        session: makeSession("sess-1"),
        turns: [],
        messages: [
          { id: "E", sessionId: "sess-1", turnId: null, index: 0, at: 100, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true },
          { id: "T", sessionId: "sess-1", turnId: null, index: 0, at: 101, placement: "opens_turn", text: "go", clientMessageId: "c1" },
        ],
      },
      submissions: [
        { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "E", outcome: "started", proof: "id", at: 100 },
      ],
    });
    expect(remappedRestore.session.messages).toHaveLength(1);
    expect(remappedRestore.submissions.c1).toMatchObject({ state: "landed", messageId: "T" });

    expect(() =>
      restoreJournalState({
        cursor: { epoch: "e1", seq: 4 },
        session: { session: makeSession("sess-1"), turns: [], messages: [] },
        submissions: [
          { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "missing", outcome: "started", proof: "text", at: 100 },
        ],
      }),
    ).toThrow(RangeError);

    // 2. Snapshot restore strips foreign session messages so later dispatch cannot land against session B.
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
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c-x", sessionId: "sess-a", intent: "steer", state: "dispatched", text: "real", at: 600 },
      },
    }) as JournalState;
    expect(afterDispatch.submissions["c-x"]?.state).toBe("dispatched");

    // 3. dispatched -> held without refusal is ignored; exact echo reconciles held if it somehow arrives.
    const noRefusalHeld = reduceJournal(afterDispatch, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 4 },
      at: 605,
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c-x", sessionId: "sess-a", intent: "steer", state: "held", text: "edited", at: 600 },
      },
    }) as JournalState;
    expect(noRefusalHeld.submissions["c-x"]?.state).toBe("dispatched");
    expect(deriveHeld(noRefusalHeld)).toEqual([]);

    // 4. Fractional seq is rejected with resync (and restoreJournalState rejects invalid seq).
    expect(reduceJournal(noRefusalHeld, {
      sessionId: "sess-a",
      cursor: { epoch: "e1", seq: 4.5 },
      at: 610,
      payload: { kind: "turn", turnId: "t1", status: "streaming" },
    })).toBe("resync");
    expect(() =>
      restoreJournalState({
        cursor: { epoch: "e1", seq: 1.5 },
        session: { session: makeSession("sess-a"), turns: [], messages: [] },
        submissions: [],
      }),
    ).toThrow(RangeError);
  });

  test("coalesces landing receipts with echoes in both arrival orders and refines only provisional outcomes", () => {
    // 1. dispatch(c) -> provisional E(c) -> atomic landed(c, messageId=T, inline T without clientId) => single [T] row.
    const atomicJoin = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 } },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1001,
        payload: { kind: "message", message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true } },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 1002,
        payload: {
          kind: "submission",
          message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go" },
          submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1000 },
        },
      },
    ]);
    expect(atomicJoin.session.messages).toHaveLength(1);
    expect(atomicJoin.session.messages?.[0]).toMatchObject({ id: "T", clientMessageId: "c1" });
    expect(atomicJoin.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "steered" });

    // Same rule when T arrived in an earlier entry without clientMessageId, and when restoring a pre-coalesced snapshot.
    const separateJoin = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 } },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1001,
        payload: { kind: "message", message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true } },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 3 },
        at: 1002,
        payload: { kind: "message", message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go" } },
      },
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 4 },
        at: 1003,
        payload: {
          kind: "submission",
          submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1000 },
        },
      },
    ]);
    expect(separateJoin.session.messages).toHaveLength(1);
    expect(separateJoin.session.messages?.[0]).toMatchObject({ id: "T", clientMessageId: "c1" });
    expect(separateJoin.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "steered" });

    const restoredJoin = restoreJournalState({
      cursor: { epoch: "e1", seq: 4 },
      session: {
        session: makeSession(),
        turns: [],
        messages: [
          { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true },
          { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go" },
        ],
      },
      submissions: [
        { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1000 },
      ],
    });
    expect(restoredJoin.session.messages).toHaveLength(1);
    expect(restoredJoin.session.messages?.[0]).toMatchObject({ id: "T", clientMessageId: "c1" });

    // 2. Reverse atomic case: canonical T(c) already present -> late atomic receipt naming provisional E(c) keeps T (no resync).
    const preCanonical = applyAll(createJournalState(makeSession()), [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 1 },
        at: 1000,
        payload: { kind: "message", message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go", clientMessageId: "c1" } },
      },
    ]);
    const reverseAtomic = reduceJournal(
      restoreJournalState({ cursor: preCanonical.cursor!, session: preCanonical.session, submissions: [] }),
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1003,
        payload: {
          kind: "submission",
          message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true },
          submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "E", outcome: "steered", proof: "id", at: 1000 },
        },
      },
    ) as JournalState;
    expect(reverseAtomic).not.toBe("resync");
    expect(reverseAtomic.session.messages).toHaveLength(1);
    expect(reverseAtomic.session.messages?.[0]?.id).toBe("T");
    expect(reverseAtomic.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "steered" });

    // Contradictory clientMessageId on target message is rejected with resync.
    expect(reduceJournal(preCanonical, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 2 },
      at: 1003,
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c-other", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1000 },
      },
    })).toBe("resync");

    // 3. Both observation orders WITHOUT explicit owner receipt converge on canonical T / steered.
    const orderProvFirst = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1001, payload: { kind: "message", message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1002, payload: { kind: "message", message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go", clientMessageId: "c1" } } },
    ]);
    const orderCanonFirst = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1002, payload: { kind: "message", message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go", clientMessageId: "c1" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1001, payload: { kind: "message", message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true } } },
    ]);
    expect(orderProvFirst.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "steered" });
    expect(orderCanonFirst.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "steered" });

    // Control: explicit owner outcome is NEVER overwritten by later canonical message observation.
    const explicitOwner = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1001, payload: { kind: "message", message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1002, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "E", outcome: "started", proof: "id", at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 4 }, at: 1003, payload: { kind: "message", message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1003, placement: "mid_turn", text: "go", clientMessageId: "c1" } } },
    ]);
    expect(explicitOwner.submissions.c1).toMatchObject({ state: "landed", messageId: "T", outcome: "started" });

    // 4. Inline receipt or standalone message CANNOT claim another send's message (c1 vs c2 on T).
    const withC1AndC2 = applyAll(preCanonical, [
      {
        sessionId: "sess-1",
        cursor: { epoch: "e1", seq: 2 },
        at: 1003,
        payload: { kind: "submission", submission: { clientMessageId: "c2", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "second", at: 1003 } },
      },
    ]);
    expect(reduceJournal(withC1AndC2, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 3 },
      at: 1004,
      payload: {
        kind: "submission",
        message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go" },
        submission: { clientMessageId: "c2", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1003 },
      },
    })).toBe("resync");
    expect(reduceJournal(withC1AndC2, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 3 },
      at: 1004,
      payload: {
        kind: "message",
        message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go", clientMessageId: "c2" },
      },
    })).toBe("resync");
    expect(withC1AndC2.submissions.c2?.text).toBe("second");

    // 5. Missing landed target T MUST NOT fall back to provisional echo E(c).
    const provOnly = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "submission", submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1001, payload: { kind: "message", message: { id: "E", sessionId: "sess-1", turnId: "t1", index: 0, at: 1001, placement: "opens_turn", text: "go", clientMessageId: "c1", provisional: true } } },
    ]);
    expect(reduceJournal(provOnly, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 3 },
      at: 1002,
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1000 },
      },
    })).toBe("resync");
    expect(() =>
      restoreJournalState({
        cursor: { epoch: "e1", seq: 3 },
        session: provOnly.session,
        submissions: [
          { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "T", outcome: "steered", proof: "text", at: 1000 },
        ],
      }),
    ).toThrow(RangeError);

    // 6. Runtime rejects non-landed submission entries carrying an inline message.
    expect(reduceJournal(provOnly, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 3 },
      at: 1002,
      payload: {
        kind: "submission",
        submission: { clientMessageId: "c1", sessionId: "sess-1", intent: "steer", state: "dispatched", text: "go", at: 1000 },
        message: { id: "T", sessionId: "sess-1", turnId: "t1", index: 1, at: 1002, placement: "mid_turn", text: "go", clientMessageId: "c1" },
      } as unknown as JournalEntry["payload"],
    })).toBe("resync");

    // 7. Re-binding a submission from one canonical message (m1) to another canonical message (m2)
    //    NEVER deletes m1 (returns resync cleanly, preserving both real transcript inputs).
    const twoCanonical = applyAll(createJournalState(makeSession()), [
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 1 }, at: 1000, payload: { kind: "message", message: { id: "m1", sessionId: "sess-1", turnId: "t1", index: 0, at: 1000, placement: "opens_turn", text: "one" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 2 }, at: 1001, payload: { kind: "message", message: { id: "m2", sessionId: "sess-1", turnId: "t1", index: 1, at: 1001, placement: "mid_turn", text: "two" } } },
      { sessionId: "sess-1", cursor: { epoch: "e1", seq: 3 }, at: 1002, payload: { kind: "submission", submission: { clientMessageId: "a", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "m1", outcome: "started", proof: "text", at: 1000 } } },
    ]);
    expect(twoCanonical.session.messages?.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(reduceJournal(twoCanonical, {
      sessionId: "sess-1",
      cursor: { epoch: "e1", seq: 4 },
      at: 1003,
      payload: { kind: "submission", submission: { clientMessageId: "a", sessionId: "sess-1", intent: "steer", state: "landed", text: null, messageId: "m2", outcome: "steered", proof: "id", at: 1000 } },
    })).toBe("resync");
    expect(twoCanonical.session.messages?.map((m) => m.id)).toEqual(["m1", "m2"]);
  });
});

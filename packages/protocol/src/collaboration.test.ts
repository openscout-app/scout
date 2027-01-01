import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import {
  validateCollaborationRecord,
  validateCollaborationEvent,
  assertValidCollaborationRecord,
  assertValidCollaborationEvent,
  isWorkItemTerminalState,
  isQuestionTerminalState,
  isCollaborationTerminalState,
  collaborationRequiresOwner,
  collaborationRequiresNextMoveOwner,
  collaborationRequiresWaitingOn,
  collaborationRequiresAcceptance,
  isWorkItem,
  isQuestion,
  collaborationRequesterId,
  validateExternalWorkContext,
  type ExternalWorkContext,
  type CollaborationRecord,
  type CollaborationEvent,
  type WorkItemRecord,
  type WorkItemState,
  type QuestionRecord,
  type QuestionState,
} from "./collaboration.js";

function makeExternalContext(): ExternalWorkContext {
  return {
    source: { adapterId: "t3-orchestrator", instanceId: "local", projectId: "project-1", workItemId: "card-1" },
    observedAt: 1_700_000_000_000,
    sourceState: "review",
    board: { id: "board-1", title: "Development", column: { id: "in-review", title: "Review" } },
    workflow: {
      activeStageId: "review-1",
      executionState: "idle",
      stages: [
        { id: "implementation-1", kind: "implementation", state: "completed", threadId: "thread-1", provider: "codex", model: "source-model" },
        { id: "review-1", kind: "review", state: "completed", threadId: "thread-2", provider: "claudeCode" },
      ],
      humanAcceptance: { required: true, state: "pending", sourceState: "awaiting-acceptance" },
    },
  };
}

function makeWorkItem(overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id: "wi-1",
    kind: "work_item",
    title: "Test work item",
    createdById: "actor-1",
    ownerId: "actor-1",
    nextMoveOwnerId: "actor-1",
    state: "open",
    acceptanceState: "none",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id: "q-1",
    kind: "question",
    title: "Test question",
    createdById: "actor-1",
    nextMoveOwnerId: "actor-1",
    state: "open",
    acceptanceState: "none",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeCollabEvent(overrides: Partial<CollaborationEvent> = {}): CollaborationEvent {
  return {
    id: "cev-1",
    recordId: "wi-1",
    recordKind: "work_item",
    kind: "created",
    actorId: "actor-1",
    at: 1_700_000_000_000,
    ...overrides,
  };
}

describe("external work context", () => {
  test("preserves source workflow, source-specific vocabulary, and minimal scoped references", () => {
    const work = makeWorkItem({
      state: "review", requestedById: "operator", acceptanceState: "pending", externalContext: makeExternalContext(),
    });
    expect(validateCollaborationRecord(work)).toEqual([]);
    expect(isCollaborationTerminalState(work)).toBe(false);
    expect(work.externalContext?.workflow?.stages?.every((stage) => stage.state === "completed")).toBe(true);
    expect(work.externalContext?.workflow?.humanAcceptance?.state).toBe("pending");
    expect(JSON.parse(JSON.stringify(work)).externalContext).toEqual(work.externalContext);

    const custom = makeExternalContext();
    custom.sourceState = "custom-column:blocked-for-design";
    required(required(custom.workflow).stages)[0].state = "provider-specific-failure";
    expect(validateCollaborationRecord(makeWorkItem({ state: "working", externalContext: custom }))).toEqual([]);

    expect(validateExternalWorkContext({ source: { adapterId: "other", instanceId: "remote", workItemId: "1" }, observedAt: 0 })).toEqual([]);
    expect(validateCollaborationRecord(makeWorkItem())).toEqual([]);
  });

  test("rejects malformed JSON, missing scoped identity, duplicate stages, and invalid acceptance without throwing", () => {
    for (const context of [null, [], "context", { source: null, observedAt: "now", board: { column: [] }, workflow: { stages: [null], humanAcceptance: null } }]) {
      expect(() => validateExternalWorkContext(context)).not.toThrow();
      expect(validateExternalWorkContext(context).length).toBeGreaterThan(0);
    }
    const malformed = { source: { adapterId: 1, instanceId: "", workItemId: false }, observedAt: Number.NaN };
    expect(validateCollaborationRecord(makeWorkItem({ externalContext: malformed as unknown as ExternalWorkContext })))
      .toContain("externalContext.source.instanceId must be a non-empty string");

    const badIdentity = makeExternalContext();
    badIdentity.source.instanceId = " ";
    badIdentity.observedAt = Number.POSITIVE_INFINITY;
    expect(validateExternalWorkContext(badIdentity)).toEqual([
      "externalContext.observedAt must be a non-negative finite timestamp",
      "externalContext.source.instanceId must be a non-empty string",
    ]);

    const badWorkflow = makeExternalContext();
    required(required(badWorkflow.workflow).stages)[1].id = "implementation-1";
    required(required(badWorkflow.workflow).humanAcceptance).state = "complete" as never;
    const errors = validateExternalWorkContext(badWorkflow);
    expect(errors).toContain("externalContext.workflow.stages[1].id must be unique within the workflow");
    expect(errors).toContain("externalContext.workflow.activeStageId must reference a supplied stage");
    expect(errors).toContain("externalContext.workflow.humanAcceptance.state must be pending, accepted, rejected, or unknown");
  });
});

describe("state invariants (exhaustive tables)", () => {
  test("work-item states satisfy terminal, owner, nextMoveOwner, and waitingOn invariants", () => {
    const WORK_ITEM_INVARIANTS: Record<WorkItemState, {
      terminal: boolean;
      owner: boolean;
      nextMoveOwner: boolean;
      waitingOn: boolean;
    }> = {
      open: { terminal: false, owner: true, nextMoveOwner: true, waitingOn: false },
      working: { terminal: false, owner: true, nextMoveOwner: true, waitingOn: false },
      waiting: { terminal: false, owner: true, nextMoveOwner: true, waitingOn: true },
      review: { terminal: false, owner: true, nextMoveOwner: true, waitingOn: false },
      done: { terminal: true, owner: false, nextMoveOwner: false, waitingOn: false },
      cancelled: { terminal: true, owner: false, nextMoveOwner: false, waitingOn: false },
    };

    for (const [state, expected] of Object.entries(WORK_ITEM_INVARIANTS) as Array<[WorkItemState, typeof WORK_ITEM_INVARIANTS[WorkItemState]]>) {
      const record = makeWorkItem({ state });
      expect(isWorkItemTerminalState(state)).toBe(expected.terminal);
      expect(isCollaborationTerminalState(record)).toBe(expected.terminal);
      expect(collaborationRequiresOwner(record)).toBe(expected.owner);
      expect(collaborationRequiresNextMoveOwner(record)).toBe(expected.nextMoveOwner);
      expect(collaborationRequiresWaitingOn(record)).toBe(expected.waitingOn);
    }
  });

  test("question states satisfy terminal, owner, nextMoveOwner, and waitingOn invariants", () => {
    const QUESTION_INVARIANTS: Record<QuestionState, {
      terminal: boolean;
      owner: boolean;
      nextMoveOwner: boolean;
      waitingOn: boolean;
    }> = {
      open: { terminal: false, owner: false, nextMoveOwner: true, waitingOn: false },
      answered: { terminal: false, owner: false, nextMoveOwner: true, waitingOn: false },
      closed: { terminal: true, owner: false, nextMoveOwner: false, waitingOn: false },
      declined: { terminal: true, owner: false, nextMoveOwner: false, waitingOn: false },
    };

    for (const [state, expected] of Object.entries(QUESTION_INVARIANTS) as Array<[QuestionState, typeof QUESTION_INVARIANTS[QuestionState]]>) {
      const record = makeQuestion({ state, ...(state === "answered" ? { answer: "yes" } : {}) });
      expect(isQuestionTerminalState(state)).toBe(expected.terminal);
      expect(isCollaborationTerminalState(record)).toBe(expected.terminal);
      expect(collaborationRequiresOwner(record)).toBe(expected.owner);
      expect(collaborationRequiresNextMoveOwner(record)).toBe(expected.nextMoveOwner);
      expect(collaborationRequiresWaitingOn(record)).toBe(expected.waitingOn);
    }
  });

  test("collaborationRequiresAcceptance checks requestedById on work items and askedById on questions", () => {
    expect(collaborationRequiresAcceptance(makeWorkItem({ acceptanceState: "none" }))).toBe(false);
    expect(collaborationRequiresAcceptance(makeWorkItem({ acceptanceState: "pending", requestedById: "actor-2" }))).toBe(true);
    expect(collaborationRequiresAcceptance(makeWorkItem({ acceptanceState: "pending", requestedById: undefined }))).toBe(false);

    expect(collaborationRequiresAcceptance(makeQuestion({ acceptanceState: "none" }))).toBe(false);
    expect(collaborationRequiresAcceptance(makeQuestion({ acceptanceState: "pending", askedById: "actor-2" }))).toBe(true);
    expect(collaborationRequiresAcceptance(makeQuestion({ acceptanceState: "pending", askedById: undefined }))).toBe(false);
  });
});

describe("validateCollaborationRecord", () => {
  test("accepts valid work items and questions across non-terminal, waiting, answered, and terminal states", () => {
    const validRecords: CollaborationRecord[] = [
      makeWorkItem(),
      makeWorkItem({ state: "done", ownerId: undefined, nextMoveOwnerId: undefined }),
      makeWorkItem({ id: "wi-1", parentId: "wi-other" }),
      makeWorkItem({ createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 }),
      makeWorkItem({ state: "waiting", waitingOn: { kind: "actor", label: "reviewer", targetId: "actor-2" } }),
      makeWorkItem({ id: "wi-1", state: "waiting", waitingOn: { kind: "work_item", label: "other", targetId: "wi-other" } }),
      makeWorkItem({ acceptanceState: "pending", requestedById: "actor-2" }),
      makeWorkItem({ state: "working" }),
      makeQuestion(),
      makeQuestion({ state: "open", ownerId: undefined }),
      makeQuestion({ state: "answered", answeredById: "actor-2", answer: "42" }),
      makeQuestion({ state: "closed", nextMoveOwnerId: undefined }),
    ];

    for (const record of validRecords) {
      expect(validateCollaborationRecord(record)).toEqual([]);
      expect(() => assertValidCollaborationRecord(record)).not.toThrow();
    }
  });

  test("rejects invalid work-item and question records with exact diagnostic messages", () => {
    const invalidCases: Array<[string, CollaborationRecord, string]> = [
      ["blank work-item id", makeWorkItem({ id: "   " }), "collaboration record id is required"],
      ["blank question id", makeQuestion({ id: "  " }), "collaboration record id is required"],
      ["blank title", makeWorkItem({ title: "" }), "collaboration title is required"],
      ["blank createdById", makeWorkItem({ createdById: " " }), "createdById is required"],
      ["parent self-reference", makeWorkItem({ id: "wi-1", parentId: "wi-1" }), "parentId cannot reference the record itself"],
      ["createdAt > updatedAt", makeWorkItem({ createdAt: 1_700_000_002_000, updatedAt: 1_700_000_001_000 }), "updatedAt must be greater than or equal to createdAt"],
      ["non-terminal work item missing ownerId", makeWorkItem({ state: "open", ownerId: undefined }), "non-terminal work items require ownerId"],
      ["non-terminal work item missing nextMoveOwnerId", makeWorkItem({ state: "working", nextMoveOwnerId: undefined }), "non-terminal collaboration records require nextMoveOwnerId"],
      ["non-terminal question missing nextMoveOwnerId", makeQuestion({ state: "open", nextMoveOwnerId: undefined }), "non-terminal collaboration records require nextMoveOwnerId"],
      ["waiting without waitingOn", makeWorkItem({ state: "waiting", waitingOn: undefined }), "waiting work items require waitingOn"],
      ["waitingOn self-reference", makeWorkItem({ id: "wi-1", state: "waiting", waitingOn: { kind: "work_item", label: "itself", targetId: "wi-1" } }), "waitingOn.targetId cannot reference the work item itself"],
      ["work-item acceptance without requestedById", makeWorkItem({ acceptanceState: "pending", requestedById: undefined }), "acceptanceState requires the corresponding requester and reviewer identities"],
      ["question acceptance without askedById", makeQuestion({ acceptanceState: "pending", askedById: undefined }), "acceptanceState requires the corresponding requester and reviewer identities"],
      ["answered question missing answer", makeQuestion({ state: "answered", answer: undefined }), "answered questions require an answer"],
      ["answered question blank answer", makeQuestion({ state: "answered", answer: "   " }), "answered questions require an answer"],
    ];

    for (const [_label, record, expectedError] of invalidCases) {
      expect(validateCollaborationRecord(record)).toContain(expectedError);
      expect(() => assertValidCollaborationRecord(record)).toThrow();
    }
  });
});

describe("validateCollaborationEvent", () => {
  test("accepts valid work-item and question events and validates required fields and target coherence", () => {
    expect(validateCollaborationEvent(makeCollabEvent())).toEqual([]);
    expect(validateCollaborationEvent(makeCollabEvent(), makeWorkItem())).toEqual([]);
    expect(validateCollaborationEvent(makeCollabEvent({ kind: "claimed" }))).toEqual([]);
    expect(
      validateCollaborationEvent(
        makeCollabEvent({ recordId: "q-1", recordKind: "question", kind: "created" }),
        makeQuestion(),
      ),
    ).toEqual([]);
    expect(() => assertValidCollaborationEvent(makeCollabEvent())).not.toThrow();

    expect(validateCollaborationEvent(makeCollabEvent({ id: "  " }))).toContain("collaboration event id is required");
    expect(validateCollaborationEvent(makeCollabEvent({ recordId: "" }))).toContain("collaboration event recordId is required");
    expect(validateCollaborationEvent(makeCollabEvent({ actorId: " " }))).toContain("collaboration event actorId is required");
    expect(validateCollaborationEvent(makeCollabEvent({ recordId: "wi-1" }), makeWorkItem({ id: "wi-99" })))
      .toContain("collaboration event recordId does not match the target record");

    const wrongKind = makeCollabEvent({ recordId: "wi-1", recordKind: "work_item" });
    (wrongKind as unknown as { recordKind: string }).recordKind = "unknown_kind";
    expect(validateCollaborationEvent(wrongKind, makeWorkItem({ id: "wi-1" })))
      .toContain("collaboration event recordKind does not match the target record");
    expect(() => assertValidCollaborationEvent(makeCollabEvent({ id: "" }))).toThrow();
  });

  test("enforces work-item-only event kinds against non-work-item and question records", () => {
    const workItemOnlyKinds = ["waiting", "progressed", "review_requested", "done", "cancelled", "claimed"] as const;

    for (const kind of workItemOnlyKinds) {
      expect(validateCollaborationEvent(makeCollabEvent({ kind }))).not.toContain(`${kind} events only apply to work items`);
      expect(validateCollaborationEvent(makeCollabEvent({ recordKind: "question", kind })))
        .toContain(`${kind} events only apply to work items`);

      const nonWorkItem = makeCollabEvent({ kind });
      (nonWorkItem as unknown as { recordKind: string }).recordKind = "not_work_item";
      expect(validateCollaborationEvent(nonWorkItem)).toContain(`${kind} events only apply to work items`);
    }
  });
});

describe("discriminated union and kind helpers", () => {
  test("narrows CollaborationRecord on kind and resolves kind-appropriate requester ids", () => {
    const describeState = (record: CollaborationRecord): string => {
      if (record.kind === "work_item") {
        return record.waitingOn ? `waiting on ${record.waitingOn.label}` : `work item ${record.state}`;
      }
      return record.answer ? `answered: ${record.answer}` : `question ${record.state}`;
    };

    const wi: CollaborationRecord = makeWorkItem({
      state: "waiting",
      waitingOn: { kind: "actor", label: "reviewer", targetId: "actor-2" },
    });
    const q: CollaborationRecord = makeQuestion({ state: "answered", answer: "yes" });
    expect(describeState(wi)).toBe("waiting on reviewer");
    expect(describeState(q)).toBe("answered: yes");
    expect(describeState(makeQuestion({ state: "open" }))).toBe("question open");

    expect(isWorkItem(wi)).toBe(true);
    expect(isQuestion(wi)).toBe(false);
    expect(isWorkItem(q)).toBe(false);
    expect(isQuestion(q)).toBe(true);
    if (isWorkItem(wi)) expect(wi.state).toBe("waiting");
    if (isQuestion(q)) expect(q.state).toBe("answered");

    expect(collaborationRequesterId(makeWorkItem({ requestedById: "asker-wi" }))).toBe("asker-wi");
    expect(collaborationRequesterId(makeQuestion({ askedById: "asker-q" }))).toBe("asker-q");
    expect(collaborationRequesterId(makeWorkItem())).toBeUndefined();
    expect(collaborationRequesterId(makeQuestion())).toBeUndefined();
  });
});

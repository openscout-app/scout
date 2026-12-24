import { describe, expect, test } from "bun:test";

import { CHECKPOINT_SCHEMA, type ScoutCheckpoint } from "./checkpoint.js";
import {
  HANDOFF_LIMITS,
  HANDOFF_SCHEMA,
  formatHandoffPointer,
  handoffByteLength,
  parseHandoff,
  serializeHandoff,
  validateHandoff,
  type ScoutHandoff,
} from "./handoff.js";

const HEAD = "049929c7a1b2c3d4e5f60718293a4b5c6d7e8f90";
const BASE = "111122223333444455556666777788889999aaaa";

function makeCheckpoint(overrides: Partial<ScoutCheckpoint> = {}): ScoutCheckpoint {
  return {
    schema: CHECKPOINT_SCHEMA,
    createdAt: 1764790000000,
    subject: {
      vcs: "git",
      objectFormat: "sha1",
      head: HEAD,
      base: BASE,
      remotes: ["github.com/example/project"],
      branch: "feat-example",
      dirty: false,
    },
    checks: [
      { command: "bun test", cwd: ".", exitCode: 0, revision: HEAD, evidence: "observed", durationMs: 1250 },
    ],
    assets: [],
    source: null,
    note: null,
    missing: [],
    ...overrides,
  };
}

function makeHandoff(overrides: Partial<ScoutHandoff> = {}): ScoutHandoff {
  return {
    schema: HANDOFF_SCHEMA,
    workId: "work-1",
    seq: 16,
    boundary: "turn_end",
    checkpoint: makeCheckpoint(),
    nextStep: "Fix the failing route test, then re-run the package check.",
    openQuestions: ["Should the old route stay as an alias?"],
    doNotRepeat: ["Patching the generated catalog by hand; the generator overwrites it."],
    refs: { nativeSessionId: "ses-123", harness: "example-harness", flightIds: ["flt-1"], postIds: [] },
    writtenById: "agent-worker",
    createdAt: 1764790001000,
    ...overrides,
  };
}

/** A checkpoint whose canonical form is large: many checks with long commands. */
function makeLargeCheckpoint(checks: number, commandCharacters: number): ScoutCheckpoint {
  return makeCheckpoint({
    checks: Array.from({ length: checks }, (_, i) => ({
      command: `run-${i}-${"x".repeat(commandCharacters)}`,
      cwd: ".",
      exitCode: 0,
      revision: HEAD,
      evidence: "observed" as const,
      durationMs: 1,
    })),
  });
}

describe("handoff record", () => {
  test("validates a record and serializes it deterministically", () => {
    const res = validateHandoff(makeHandoff());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const a = serializeHandoff(res.handoff);
    const b = serializeHandoff(JSON.parse(a) as ScoutHandoff);
    expect(a).toBe(b);
    expect(a.endsWith("\n")).toBe(true);
    expect(res.byteSize).toBe(handoffByteLength(a));
    expect(res.byteSize).toBeLessThanOrEqual(HANDOFF_LIMITS.serializedBytes);
  });

  test("serialization is independent of input key order", () => {
    const handoff = makeHandoff();
    const reordered = Object.fromEntries(Object.entries(handoff).reverse()) as unknown as ScoutHandoff;
    expect(serializeHandoff(reordered)).toBe(serializeHandoff(handoff));
  });

  test("parseHandoff round-trips canonical text", () => {
    const text = serializeHandoff(makeHandoff());
    const res = parseHandoff(text);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(serializeHandoff(res.handoff)).toBe(text);
  });

  test("parseHandoff rejects malformed JSON", () => {
    const res = parseHandoff("{not json");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toEqual(["handoff text is not valid JSON"]);
  });

  test("accepts a synthesised record with an empty next step and no checks", () => {
    const res = validateHandoff(
      makeHandoff({
        nextStep: "",
        openQuestions: [],
        doNotRepeat: [],
        refs: { flightIds: [], postIds: [] },
        checkpoint: makeCheckpoint({ checks: [], missing: ["no_checks"] }),
      }),
    );
    expect(res.ok).toBe(true);
  });

  test("records a dirty tree instead of hiding it", () => {
    const checkpoint = makeCheckpoint({
      subject: { ...makeCheckpoint().subject, dirty: true },
      checks: [{ command: "bun test", cwd: ".", exitCode: 0, revision: null, evidence: "observed", durationMs: 5 }],
      missing: ["worktree_dirty", "check_unbound"],
    });
    const res = validateHandoff(makeHandoff({ checkpoint }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(formatHandoffPointer(res.handoff)).toContain("the tree was dirty at the boundary");
  });

  describe("16 KiB cap", () => {
    test("the cap is exactly 16 KiB", () => {
      expect(HANDOFF_LIMITS.serializedBytes).toBe(16384);
    });

    test("refuses a record whose canonical form exceeds the cap", () => {
      const res = validateHandoff(makeHandoff({ checkpoint: makeLargeCheckpoint(32, 900) }));
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]).toContain("the cap is 16384 bytes");
    });

    test("accepts at the cap and refuses one byte over", () => {
      // Tune the checkpoint note so the canonical form lands exactly on the cap.
      const withNote = (note: string): ScoutHandoff =>
        makeHandoff({ checkpoint: { ...makeLargeCheckpoint(14, 900), note } });
      const baseBytes = handoffByteLength(serializeHandoff(withNote("")));
      const room = HANDOFF_LIMITS.serializedBytes - baseBytes;
      expect(room).toBeGreaterThan(0);
      expect(room).toBeLessThan(4000);

      const atCap = withNote("n".repeat(room));
      expect(handoffByteLength(serializeHandoff(atCap))).toBe(HANDOFF_LIMITS.serializedBytes);
      const okRes = validateHandoff(atCap);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) expect(okRes.byteSize).toBe(HANDOFF_LIMITS.serializedBytes);

      const over = validateHandoff(withNote("n".repeat(room + 1)));
      expect(over.ok).toBe(false);
      if (over.ok) return;
      expect(over.errors[0]).toContain("16385 bytes");
    });

    test("counts UTF-8 bytes, not characters", () => {
      // Every field is inside its character limit; only the byte count is over.
      const note = "\u{1F9ED}".repeat(1900); // 3,800 UTF-16 units, 7,600 UTF-8 bytes
      expect(note.length).toBeLessThanOrEqual(4000);
      const handoff = makeHandoff({ checkpoint: { ...makeLargeCheckpoint(10, 900), note } });
      const characters = serializeHandoff(handoff).length;
      expect(characters).toBeLessThan(HANDOFF_LIMITS.serializedBytes);
      const res = validateHandoff(handoff);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.errors[0]).toContain("the cap is 16384 bytes");
    });

    test("parseHandoff refuses oversized text before parsing it", () => {
      // Not JSON at all: a parse attempt would report a JSON error instead.
      const res = parseHandoff("x".repeat(HANDOFF_LIMITS.serializedBytes + 1));
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.errors).toEqual(["handoff text is 16385 bytes; the cap is 16384 bytes"]);
    });

    test("parseHandoff refuses a valid record padded past the cap", () => {
      const padded = `${JSON.stringify(makeHandoff())}${" ".repeat(HANDOFF_LIMITS.serializedBytes)}`;
      expect(parseHandoff(padded).ok).toBe(false);
    });
  });

  describe("shape and limits", () => {
    const failing: Array<[string, unknown, string]> = [
      ["non-object", [], "handoff must be a JSON object"],
      ["wrong schema", { ...makeHandoff(), schema: "scout.handoff/v2" }, "schema must be scout.handoff/v1"],
      ["unknown field", { ...makeHandoff(), transcript: "..." }, "unexpected top-level field: transcript"],
      ["zero seq", makeHandoff({ seq: 0 }), "seq must be a positive integer"],
      ["fractional seq", makeHandoff({ seq: 1.5 }), "seq must be a positive integer"],
      ["bad boundary", { ...makeHandoff(), boundary: "whenever" }, "boundary must be one of"],
      ["empty workId", makeHandoff({ workId: " " }), "workId must be a non-empty bounded id"],
      ["empty author", makeHandoff({ writtenById: "" }), "writtenById must be a non-empty bounded id"],
      ["bad createdAt", makeHandoff({ createdAt: -1 }), "createdAt must be a positive integer"],
      [
        "long next step",
        makeHandoff({ nextStep: "a".repeat(HANDOFF_LIMITS.nextStepCharacters + 1) }),
        "nextStep exceeds max (600 characters)",
      ],
      ["control char in next step", makeHandoff({ nextStep: "bad\u0000step" }), "nextStep must not contain control"],
      [
        "too many questions",
        makeHandoff({ openQuestions: ["a", "b", "c", "d", "e", "f"] }),
        "openQuestions exceeds max (5)",
      ],
      [
        "long question",
        makeHandoff({ openQuestions: ["q".repeat(HANDOFF_LIMITS.questionCharacters + 1)] }),
        "openQuestions[0] must be",
      ],
      ["multi-line question", makeHandoff({ openQuestions: ["one\ntwo"] }), "openQuestions[0] must be"],
      [
        "too many do-not-repeat entries",
        makeHandoff({ doNotRepeat: ["a", "b", "c", "d", "e", "f"] }),
        "doNotRepeat exceeds max (5)",
      ],
      ["empty do-not-repeat entry", makeHandoff({ doNotRepeat: [""] }), "doNotRepeat[0] must be"],
      ["missing refs", { ...makeHandoff(), refs: null }, "refs must be an object"],
      [
        "unknown refs field",
        { ...makeHandoff(), refs: { flightIds: [], postIds: [], body: "..." } },
        "unexpected refs field: body",
      ],
      [
        "duplicate flight id",
        makeHandoff({ refs: { flightIds: ["f", "f"], postIds: [] } }),
        "refs.flightIds[1] is duplicated",
      ],
      [
        "invalid checkpoint",
        { ...makeHandoff(), checkpoint: { ...makeCheckpoint(), schema: "nope" } },
        "checkpoint: schema must be scout.checkpoint/v1",
      ],
      [
        "abbreviated head",
        { ...makeHandoff(), checkpoint: { ...makeCheckpoint(), subject: { ...makeCheckpoint().subject, head: "049929c" } } },
        "checkpoint: subject.head must be a full sha1 Git OID",
      ],
    ];

    for (const [name, input, message] of failing) {
      test(`rejects ${name}`, () => {
        const res = validateHandoff(input);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((error) => error.includes(message))).toBe(true);
      });
    }

    test("next step may span lines", () => {
      expect(validateHandoff(makeHandoff({ nextStep: "First this.\nThen that." })).ok).toBe(true);
    });

    test("does not mutate its input", () => {
      const input = makeHandoff();
      const before = JSON.stringify(input);
      validateHandoff(input);
      expect(JSON.stringify(input)).toBe(before);
    });
  });

  describe("wake pointer", () => {
    test("formats a deterministic pointer for the next wake", () => {
      const handoff = makeHandoff();
      const pointer = formatHandoffPointer(handoff, {
        workTitle: "Move the session route",
        cause: "probe gh-run moved from failed to succeeded",
      });
      expect(pointer).toBe(
        [
          "Wake #17 for work item work-1: Move the session route",
          "Cause: probe gh-run moved from failed to succeeded",
          "Handoff: seq 16, boundary turn_end, written by agent-worker",
          `Revision: ${HEAD} on feat-example`,
          "Checks: 1 observed: 1 passed at HEAD, 0 failed, 0 not bound to HEAD",
          "Next step: Fix the failing route test, then re-run the package check.",
          "Open questions (1):",
          "- Should the old route stay as an alias?",
          "Do not repeat (1):",
          "- Patching the generated catalog by hand; the generator overwrites it.",
          "Previous session: example-harness ses-123 (find it with session search; it is not included here)",
          "Read the rest yourself: git log and git status in the worktree, and the handoff record for full detail.",
        ].join("\n"),
      );
      expect(formatHandoffPointer(handoff, {
        workTitle: "Move the session route",
        cause: "probe gh-run moved from failed to succeeded",
      })).toBe(pointer);
    });

    test("defaults the wake number to seq + 1 and honors an explicit one", () => {
      expect(formatHandoffPointer(makeHandoff({ seq: 1 })).split("\n")[0]).toBe("Wake #2 for work item work-1");
      expect(formatHandoffPointer(makeHandoff(), { wake: 40 }).split("\n")[0]).toBe("Wake #40 for work item work-1");
    });

    test("says so when no next step was recorded", () => {
      const pointer = formatHandoffPointer(makeHandoff({ nextStep: "", openQuestions: [], doNotRepeat: [] }));
      expect(pointer).toContain("Next step: none recorded; read the worktree and the work item before acting");
      expect(pointer).not.toContain("Open questions");
      expect(pointer).not.toContain("Do not repeat");
    });

    test("summarizes failed and unbound checks without their output", () => {
      const checkpoint = makeCheckpoint({
        subject: { ...makeCheckpoint().subject, branch: null },
        checks: [
          { command: "bun test", cwd: ".", exitCode: 1, revision: HEAD, evidence: "observed", durationMs: 5 },
          { command: "bun run check", cwd: ".", exitCode: 0, revision: null, evidence: "observed", durationMs: 5 },
          { command: "bun run lint", cwd: ".", exitCode: 0, revision: HEAD, evidence: "observed", durationMs: 5 },
        ],
        missing: ["check_unbound"],
      });
      const pointer = formatHandoffPointer(makeHandoff({ checkpoint }));
      expect(pointer).toContain("Checks: 3 observed: 1 passed at HEAD, 1 failed, 1 not bound to HEAD");
      expect(pointer).toContain(`Revision: ${HEAD} (detached)`);
    });

    test("bounds and flattens caller-supplied context", () => {
      const pointer = formatHandoffPointer(makeHandoff(), {
        workTitle: `Title\nwith a break ${"t".repeat(400)}`,
        cause: "c".repeat(1000),
      });
      const [first, second] = pointer.split("\n");
      expect(first).toContain("Title with a break");
      expect(first!.length).toBeLessThanOrEqual("Wake #17 for work item work-1: ".length + HANDOFF_LIMITS.pointerTitleCharacters);
      expect(second!.length).toBeLessThanOrEqual("Cause: ".length + HANDOFF_LIMITS.pointerCauseCharacters);
      expect(second!.endsWith("...")).toBe(true);
    });

    test("stays a pointer: bounded far below the record cap", () => {
      const full = makeHandoff({
        nextStep: "s".repeat(HANDOFF_LIMITS.nextStepCharacters),
        openQuestions: Array.from({ length: 5 }, (_, i) => `${i}${"q".repeat(239)}`),
        doNotRepeat: Array.from({ length: 5 }, (_, i) => `${i}${"d".repeat(239)}`),
        checkpoint: { ...makeLargeCheckpoint(6, 900), note: "n".repeat(4000) },
      });
      expect(validateHandoff(full).ok).toBe(true);
      const pointer = formatHandoffPointer(full, { workTitle: "t".repeat(500), cause: "c".repeat(500) });
      expect(handoffByteLength(pointer)).toBeLessThan(4096);
      // The checkpoint note and check commands are never copied into the pointer.
      expect(pointer).not.toContain("nnnn");
      expect(pointer).not.toContain("run-0-");
    });
  });
});

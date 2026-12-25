import { describe, expect, test } from "bun:test";

import {
  MEMORY_PROPOSAL_LIMITS,
  MEMORY_PROPOSAL_SCHEMA,
  defaultMemoryProposalExpiry,
  memoryProposalBodyBytes,
  resolveProposalVerdict,
  validateMemoryProposal,
  validateProposalBatch,
  type MemoryProposal,
  type MemoryProposalBatch,
} from "./index.js";

const T0 = Date.UTC(2026, 0, 1);

function proposal(overrides: Partial<MemoryProposal> = {}): MemoryProposal {
  return {
    schema: MEMORY_PROPOSAL_SCHEMA,
    id: "prop-1",
    scope: "repo:scout",
    kind: "keep_clue",
    title: "Ports for dev instance",
    body: "The dev instance uses runtime port 24400.",
    evidence: [{ kind: "commit", ref: "abc1234" }],
    generatedAt: T0,
    expiresAt: defaultMemoryProposalExpiry(T0),
    ...overrides,
  };
}

function batch(count: number): MemoryProposalBatch {
  return {
    schema: MEMORY_PROPOSAL_SCHEMA,
    runId: "run-1",
    generatedAt: T0,
    proposals: Array.from({ length: count }, (_, i) => proposal({ id: `prop-${i}` })),
  };
}

function errorsOf(result: ReturnType<typeof validateMemoryProposal>): string[] {
  return result.ok ? [] : result.errors;
}

describe("memory proposal limits", () => {
  test("exposes the fixed limits", () => {
    expect(MEMORY_PROPOSAL_LIMITS).toEqual({
      maxProposalsPerRun: 7,
      maxBodyBytes: 2048,
      maxEvidenceRefs: 8,
      defaultKeepDays: 14,
    });
    expect(Object.isFrozen(MEMORY_PROPOSAL_LIMITS)).toBe(true);
    expect(defaultMemoryProposalExpiry(T0) - T0).toBe(14 * 24 * 60 * 60 * 1000);
  });
});

describe("validateMemoryProposal", () => {
  test("accepts a valid proposal and round-trips through JSON", () => {
    const p = proposal({
      kind: "update_guidance",
      targetFile: "AGENTS.md",
      patch: "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-old\n+new\n",
    });
    expect(validateMemoryProposal(p)).toEqual({ ok: true });
    const copy = JSON.parse(JSON.stringify(p)) as MemoryProposal;
    expect(copy).toEqual(p);
    expect(validateMemoryProposal(copy)).toEqual({ ok: true });
    const b = batch(3);
    expect(validateProposalBatch(JSON.parse(JSON.stringify(b)))).toEqual({ ok: true });
  });

  test("accepts a body of exactly 2 KiB and rejects one byte more", () => {
    expect(validateMemoryProposal(proposal({ body: "a".repeat(2048) })).ok).toBe(true);
    expect(errorsOf(validateMemoryProposal(proposal({ body: "a".repeat(2049) }))))
      .toContain("body exceeds 2048 UTF-8 bytes");
  });

  test("counts UTF-8 bytes, not characters", () => {
    const body = "é".repeat(1025); // 2050 bytes, 1025 chars
    expect(memoryProposalBodyBytes(body)).toBe(2050);
    expect(validateMemoryProposal(proposal({ body })).ok).toBe(false);
  });

  test("rejects missing or empty evidence", () => {
    expect(errorsOf(validateMemoryProposal(proposal({ evidence: [] }))))
      .toContain("evidence must contain at least one ref");
    const { evidence: _omit, ...noEvidence } = proposal();
    expect(validateMemoryProposal(noEvidence as MemoryProposal).ok).toBe(false);
  });

  test("rejects too many, malformed, or unresolved evidence refs", () => {
    const nine = Array.from({ length: 9 }, (_, i) => ({ kind: "session" as const, ref: `s-${i}` }));
    expect(errorsOf(validateMemoryProposal(proposal({ evidence: nine })))).toContain("evidence exceeds 8 refs");
    expect(validateMemoryProposal(proposal({ evidence: [{ kind: "url" as never, ref: "x" }] })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ evidence: [{ kind: "pr", ref: " " }] })).ok).toBe(false);
    const result = validateMemoryProposal(proposal(), { resolveEvidence: () => false });
    expect(errorsOf(result)).toContain("evidence[0] does not resolve: commit:abc1234");
    expect(validateMemoryProposal(proposal(), { resolveEvidence: () => true })).toEqual({ ok: true });
  });

  test("rejects bad scope, kind, schema, title, and timestamps", () => {
    expect(validateMemoryProposal(proposal({ scope: "global:x" as never })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ scope: "repo:   " })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ scope: "repo:" as never })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ kind: "rewrite" as never })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ schema: "scout.memory-proposal/v2" as never })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ title: "" })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ id: "" })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ expiresAt: T0 })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ generatedAt: Number.NaN })).ok).toBe(false);
    expect(validateMemoryProposal(null as never)).toEqual({ ok: false, errors: ["proposal must be an object"] });
    for (const scope of ["repo:a", "workspace:a", "role:a", "room:a"] as const) {
      expect(validateMemoryProposal(proposal({ scope })).ok).toBe(true);
    }
  });

  test("short-circuits evidence resolution on excess refs and caps ref length", () => {
    let calls = 0;
    const hundred = Array.from({ length: 100 }, (_, i) => ({ kind: "pr" as const, ref: `pr-${i}` }));
    expect(validateMemoryProposal(proposal({ evidence: hundred }), { resolveEvidence: () => { calls += 1; return true; } }).ok).toBe(false);
    expect(calls).toBe(0);
    expect(validateMemoryProposal(proposal({ evidence: [{ kind: "pr", ref: "x".repeat(513) }] })).ok).toBe(false);
  });

  test("enforces canonical scopes, target files, typed patches and safe timestamps", () => {
    expect(validateMemoryProposal(proposal({ scope: "repo:openscout-app/scout" })).ok).toBe(true);
    for (const badScope of ["repo:../x", "room:a\n", "room:c:d", "repo:a/b/c", "room: ", "operator"]) {
      expect(validateMemoryProposal(proposal({ scope: badScope as never })).ok).toBe(false);
    }
    for (const badTarget of ["./x", "a//b", "a\\b.md", "C:\\x", "..\\x", "x\u0000y"]) {
      expect(validateMemoryProposal(proposal({ kind: "update_guidance", targetFile: badTarget })).ok).toBe(false);
    }
    expect(validateMemoryProposal(proposal({ kind: "update_guidance", targetFile: "AGENTS.md", patch: 42 as never })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ generatedAt: -1 })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ generatedAt: 0.5 })).ok).toBe(false);
  });

  test("guidance edits need a repository-relative target file", () => {
    expect(errorsOf(validateMemoryProposal(proposal({ kind: "update_guidance" }))))
      .toContain("update_guidance requires targetFile");
    expect(errorsOf(validateMemoryProposal(proposal({ patch: "+x" })))).toContain("patch requires targetFile");
    for (const targetFile of ["..\\outside.md", "C:\\docs\\note.md", "\\\\share\\note.md", "docs/notes\0.md"]) {
      expect(validateMemoryProposal(proposal({ targetFile })).ok).toBe(false);
    }
    expect(validateMemoryProposal(proposal({ targetFile: "/etc/passwd" })).ok).toBe(false);
    expect(validateMemoryProposal(proposal({ targetFile: "../outside.md" })).ok).toBe(false);
  });
});

describe("validateProposalBatch", () => {
  test("accepts up to 7 proposals and rejects 8", () => {
    expect(validateProposalBatch(batch(0))).toEqual({ ok: true });
    expect(validateProposalBatch(batch(7))).toEqual({ ok: true });
    const result = validateProposalBatch(batch(8));
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toContain("batch exceeds 7 proposals per run");
  });

  test("surfaces per-proposal errors with their index", () => {
    const b = batch(2);
    b.proposals[1] = proposal({ id: "prop-x", evidence: [], body: "a".repeat(3000) });
    const result = validateProposalBatch(b);
    const errors = result.ok ? [] : result.errors;
    expect(errors).toContain("proposals[1]: evidence must contain at least one ref");
    expect(errors).toContain("proposals[1]: body exceeds 2048 UTF-8 bytes");
  });

  test("rejects duplicate ids, bad schema, and missing runId", () => {
    const b = batch(2);
    b.proposals[1] = proposal({ id: "prop-0" });
    expect(validateProposalBatch(b).ok).toBe(false);
    expect(validateProposalBatch({ ...batch(1), runId: "" }).ok).toBe(false);
    expect(validateProposalBatch({ ...batch(1), schema: "x" as never }).ok).toBe(false);
    expect(validateProposalBatch({ ...batch(1), proposals: undefined as never }).ok).toBe(false);
    expect(validateProposalBatch(undefined as never).ok).toBe(false);
  });

  test("passes the evidence resolver through", () => {
    expect(validateProposalBatch(batch(2), { resolveEvidence: () => false }).ok).toBe(false);
  });
});

describe("resolveProposalVerdict", () => {
  const p = proposal();
  const before = T0 + 1000;
  const after = p.expiresAt + 1;

  test("operator resolves before expiry with each verdict", () => {
    for (const verdict of ["promote", "keep_14d", "discard"] as const) {
      expect(resolveProposalVerdict(p, { now: before, operatorDecision: verdict, actorIsOperator: true }))
        .toEqual({ status: "resolved", verdict, source: "operator" });
    }
  });

  test("non-operator is refused", () => {
    const result = resolveProposalVerdict(p, { now: before, operatorDecision: "promote", actorIsOperator: false });
    expect(result.status).toBe("refused");
    const late = resolveProposalVerdict(p, { now: after, operatorDecision: "promote", actorIsOperator: false });
    expect(late.status).toBe("refused");
  });

  test("unknown verdicts are refused", () => {
    expect(resolveProposalVerdict(p, { now: before, operatorDecision: "apply" as never, actorIsOperator: true }).status)
      .toBe("refused");
  });

  test("unanswered proposals stay pending before expiry", () => {
    expect(resolveProposalVerdict(p, { now: before, actorIsOperator: false })).toEqual({ status: "pending" });
  });

  test("unanswered proposals lapse to discard at and after expiry", () => {
    const lapsed = { status: "lapsed", verdict: "discard", source: "expiry" } as const;
    expect(resolveProposalVerdict(p, { now: p.expiresAt, actorIsOperator: false })).toEqual(lapsed);
    expect(resolveProposalVerdict(p, { now: after, actorIsOperator: true })).toEqual(lapsed);
  });

  test("a late operator promote cannot override the lapse", () => {
    expect(resolveProposalVerdict(p, { now: after, operatorDecision: "promote", actorIsOperator: true }))
      .toEqual({ status: "lapsed", verdict: "discard", source: "expiry" });
  });

  test("refuses malformed clocks and non-boolean truthy operator flags", () => {
    expect(resolveProposalVerdict(p, { now: Number.NaN, operatorDecision: "promote", actorIsOperator: true }).status)
      .toBe("refused");
    expect(resolveProposalVerdict({ expiresAt: Number.NaN }, { now: before, operatorDecision: "promote", actorIsOperator: true }).status)
      .toBe("refused");
    expect(resolveProposalVerdict(p, { now: before, operatorDecision: "promote", actorIsOperator: "false" as never }).status)
      .toBe("refused");
  });
});

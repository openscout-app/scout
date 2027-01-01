import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import { CHECKPOINT_SCHEMA, deriveCheckpointMissingFlags, type ScoutCheckpoint } from "./checkpoint.js";
import { WORK_SWARM_CHECKPOINTS_METADATA_KEY, type WorkTaskCheckpoint } from "./board-swarm.js";
import type { WorkItemRecord } from "./collaboration.js";
import {
  WORK_HANDOFF_LIMITS,
  WORK_HANDOFF_METADATA_KEY,
  formatWorkHandoffOffer,
  workHandoffContextOf,
  workHandoffLapse,
  workHandoffOf,
  workHandoffOutlivesFlight,
  type WorkHandoffOffer,
  type WorkHandoffState,
} from "./work-handoff.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

function check(command: string, exitCode = 0, revision: string | null = HEAD): ScoutCheckpoint["checks"][number] {
  return { command, cwd: ".", exitCode, revision, evidence: "observed", durationMs: 10 };
}

function verification(checks: ScoutCheckpoint["checks"], head = HEAD): ScoutCheckpoint {
  const subject: ScoutCheckpoint["subject"] = { vcs: "git", objectFormat: "sha1", remotes: [], head, base: null, branch: "topic", dirty: false };
  return {
    schema: CHECKPOINT_SCHEMA, createdAt: 1764790000000, subject, checks, assets: [], source: null, note: null,
    missing: deriveCheckpointMissingFlags(subject, checks),
  };
}

function checkpoint(input: Partial<WorkTaskCheckpoint> = {}): WorkTaskCheckpoint {
  return {
    id: "cp-1", parentCheckpointId: null, workId: "work-1", leaseGeneration: 1, actorId: "lead", createdAt: 100, status: "progress",
    summary: "Parser done", branch: "topic", headCommit: HEAD, contentSha256: "c".repeat(64), contextPaths: ["src/parser.ts"], artifacts: [], ...input,
  };
}

function work(checkpoints: WorkTaskCheckpoint[] = [], input: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id: "work-1", kind: "work_item", title: "Ship the parser", createdById: "operator", ownerId: "lead", nextMoveOwnerId: "lead",
    state: "working", acceptanceState: "none", createdAt: 1, updatedAt: 1,
    metadata: checkpoints.length ? { [WORK_SWARM_CHECKPOINTS_METADATA_KEY]: checkpoints } : {}, ...input,
  };
}

function offer(input: Partial<WorkHandoffOffer> = {}): WorkHandoffOffer {
  return {
    id: "handoff-1", status: "pending", from: { id: "lead", name: "Lead" }, to: { id: "next", name: "Next" }, offeredById: "lead", offeredAt: 200,
    items: [], left: [], delivery: { state: "sent" }, ...input,
  };
}

function withHandoff(record: WorkItemRecord, state: Partial<WorkHandoffState> = {}): WorkItemRecord {
  const handoff: WorkHandoffState = { version: 1, passes: 0, offer: offer(), ...state };
  return { ...record, metadata: { ...record.metadata, [WORK_HANDOFF_METADATA_KEY]: handoff } };
}

describe("what an offer can carry", () => {
  test("a bare work item offers only the task, and invents no evidence", () => {
    expect(workHandoffContextOf(work())).toEqual([
      { id: "task", kind: "task", label: "The task", required: true, detail: "Ship the parser" },
    ]);
  });

  test("checks are a count and a reference to the checkpoint, never its private commands", () => {
    const items = workHandoffContextOf(work([checkpoint({
      verification: verification([check("bun test"), check("bun run lint", 1), check("cat /srv/private/.env")]),
    })]));
    expect(items.map((item) => item.kind)).toEqual(["task", "progress", "verification", "files"]);
    const checks = items[2];
    expect(checks.required).toBeUndefined();
    expect(checks.detail).toBe("2 of 3 checks passed at aaaaaaa. Failed: bun run lint.");
    expect(checks.ref).toEqual({ checkpointId: "cp-1", headCommit: HEAD, contentSha256: "c".repeat(64) });
    expect(JSON.stringify(items)).not.toContain("/srv/private");
    const body = formatWorkHandoffOffer(work(), offer({ items }));
    expect(body).toContain('checkpoint_review({"workId":"work-1","checkpointId":"cp-1"})');
    expect(body).not.toContain("/srv/private");
    expect(formatWorkHandoffOffer(work(), offer({ items: items.filter(i => i.kind !== "verification") }))).not.toContain("checkpoint_review");
  });

  test("passing without a revision, or before newer progress, cannot certify the current head", () => {
    const entry = checkpoint({ verification: verification([check("bun test", 0, null)]) });
    const items = workHandoffContextOf(work([entry, checkpoint({ id: "cp-2" })]));
    const details = required(items.find(item => item.kind === "verification")).detail;
    expect(details).toContain("no clean revision binding");
    expect(details).toContain("earlier checkpoint");
    expect(details).not.toContain("passed at");
  });

  test("checks from an earlier commit say so", () => {
    const items = workHandoffContextOf(work([
      checkpoint({ id: "cp-1", headCommit: OLD, verification: verification([check("bun test", 0, OLD)], OLD) }),
      checkpoint({ id: "cp-2", summary: "Rewrote it", contextPaths: [] }),
    ]));
    const checks = required(items.find((item) => item.kind === "verification"));
    expect(checks.earlierHead).toBe(true);
    expect(checks.ref?.checkpointId).toBe("cp-1");
    expect(checks.detail).toContain("The latest checkpoint is at aaaaaaa, so these checks are for earlier code.");
    expect(items.find((item) => item.kind === "progress")?.detail).toBe("Rewrote it (branch topic)");
  });

  test("an unreadable verification record is named, not described", () => {
    const items = workHandoffContextOf(work([checkpoint({ verification: { schema: "other" } as never })]));
    expect(items.find((item) => item.kind === "verification")?.detail).toBe("Checkpoint cp-1 has a verification record that cannot be shown.");
  });

  test("a long summary is cut to the limit", () => {
    const [task] = workHandoffContextOf(work([], { summary: "x".repeat(5000) }));
    expect(task.detail).toHaveLength(WORK_HANDOFF_LIMITS.detailCharacters);
    expect(task.detail).toEndWith("…");
  });
});

describe("an open offer", () => {
  test("lapses when the lead changes another way or the work closes", () => {
    expect(workHandoffLapse(work(), offer())).toBeUndefined();
    expect(workHandoffLapse(work([], { ownerId: "someone" }), offer())).toContain("someone has the work now");
    expect(workHandoffLapse(work([], { state: "done" }), offer())).toBe("The work is done.");
    expect(workHandoffLapse(work([], { state: "done" }), offer({ status: "declined" }))).toBeUndefined();
  });

  test("malformed state reads as no handoff", () => {
    const metadata = { [WORK_HANDOFF_METADATA_KEY]: { version: 1, offer: { id: "x" } } };
    expect(workHandoffOf(work([], { metadata }))).toBeUndefined();
  });

  test("the message names every item sent, what was left out, and that a reply does not accept", () => {
    const body = formatWorkHandoffOffer(work(), offer({
      items: [
        { id: "task", kind: "task", label: "The task", detail: "Ship the parser", required: true },
        { id: "note", kind: "note", label: "Note", detail: "Mind the lexer" },
      ],
      left: [{ id: "waiting", kind: "waiting", label: "Waiting on" }],
    }));
    expect(body).toContain("- The task: Ship the parser\n- Note: Mind the lexer");
    expect(body).toContain("Not included: waiting on.");
    expect(body).toContain('execute({"op":"handoff.accept","args":{"workId":"work-1","handoffId":"handoff-1"}})');
    expect(body).toContain("scout execute handoff.accept workId=work-1 handoffId=handoff-1");
    expect(body).toContain("A reply alone does not accept.");
  });
});

describe("a flight's end and the work it was asked for", () => {
  const lead = { targetAgentId: "lead", askedAt: 50 };

  test("the lead's turn ending does not end work it has on offer", () => {
    expect(workHandoffOutlivesFlight(work(), lead)).toBe(false);
    expect(workHandoffOutlivesFlight(withHandoff(work()), lead)).toBe(true);
    expect(workHandoffOutlivesFlight(withHandoff(work()), lead, { ignoreOpenOffer: true })).toBe(false);
    expect(workHandoffOutlivesFlight(withHandoff(work(), { offer: offer({ status: "declined" }) }), lead)).toBe(false);
  });

  test("a former lead cannot finish work that was passed on after it was asked", () => {
    const passed = withHandoff(work([], { ownerId: "next" }), {
      passes: 1, lastPass: { offerId: "handoff-1", fromId: "lead", toId: "next", at: 300 }, offer: offer({ status: "accepted" }),
    });
    expect(workHandoffOutlivesFlight(passed, lead)).toBe(true);
    expect(workHandoffOutlivesFlight(passed, { targetAgentId: "next", askedAt: 50 })).toBe(false);
    // Asked again after the pass: that turn is new work, not a leftover.
    expect(workHandoffOutlivesFlight(passed, { targetAgentId: "lead", askedAt: 400 })).toBe(false);
  });
});

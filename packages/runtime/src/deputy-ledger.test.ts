import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuestionRecord } from "@openscout/protocol";

import { deputyLedgerEntryForPermission } from "./broker-permission-deputy.js";
import type { PermissionDecisionLog } from "./broker-permission-service.js";
import { DeputyLedger, DeputyLedgerError, deputyLedgerEntryForDefaultAction } from "./deputy-ledger.js";
import { openLocalEveRoleStore, parseRoleAutonomy } from "./eve-role-store.js";

function withLedger<T>(run: (ledger: DeputyLedger, path: string, tick: (ms: number) => void) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "scout-deputy-ledger-"));
  const path = join(dir, "logs", "deputy-ledger.jsonl");
  let now = 1_000;
  let n = 0;
  try {
    return run(new DeputyLedger({ path, now: () => now, createId: () => `dwy-${++n}` }), path, ms => { now += ms; });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const base = { kind: "permission_deputy", actorId: "lead", subjectId: "permission-1", decision: "once",
  rationale: "Swarm lead lead approved once.", reversible: false } as const;

describe("deputy ledger", () => {
  test("records immutable entries, newest first, and filters by kind, since and review", () => withLedger((ledger, _path, tick) => {
    const first = ledger.record(base);
    tick(10);
    const second = ledger.record({ ...base, kind: "default_action", subjectId: "inv-2", decision: "staging", flightId: "flt-2", workId: "work-2" });
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => { (first as { decision: string }).decision = "deny"; }).toThrow();
    expect(ledger.list().map(entry => entry.id)).toEqual([second.id, first.id]);
    expect(ledger.list({ kind: "default_action" })).toMatchObject([{ subjectId: "inv-2", flightId: "flt-2", workId: "work-2" }]);
    expect(ledger.list({ since: 1_005 }).map(entry => entry.id)).toEqual([second.id]);
    expect(ledger.list({ limit: 1 })).toHaveLength(1);
    ledger.ack(first.id, "operator");
    expect(ledger.list({ unreviewed: true }).map(entry => entry.id)).toEqual([second.id]);
  }));

  test("is append-only on disk: an ack appends a review line and never rewrites the entry", () => withLedger((ledger, path, tick) => {
    const entry = ledger.record({ ...base, id: "dwy-permission-permission-1" });
    const before = readFileSync(path, "utf8");
    tick(5);
    const reviewed = ledger.ack(entry.id, "operator", "Checked");
    expect(reviewed).toMatchObject({ id: entry.id, reviewedAt: 1_005, reviewedBy: "operator", decision: "once" });
    const after = readFileSync(path, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.trim().split("\n").map(line => JSON.parse(line).type)).toEqual(["entry", "review"]);
    // A second ack keeps the first review; a reopened ledger reads the same state.
    tick(5);
    expect(ledger.ack(entry.id, "someone-else", "Replacement").reviewedAt).toBe(1_005);
    expect(new DeputyLedger({ path }).get(entry.id)).toMatchObject({ reviewedAt: 1_005, reviewedBy: "operator", reviewNote: "Checked" });
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
  }));

  test("a stable id records once; unknown ids, kinds and empty fields are refused", () => withLedger((ledger, path) => {
    const a = ledger.record({ ...base, id: "dwy-x" });
    const b = ledger.record({ ...base, id: "dwy-x", decision: "deny" });
    expect(b).toEqual(a);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
    expect(() => ledger.ack("missing", "operator")).toThrow(DeputyLedgerError);
    expect(() => ledger.record({ ...base, kind: "spend" as never })).toThrow("unknown ledger kind");
    expect(() => ledger.record({ ...base, rationale: " " })).toThrow("rationale is required");
  }));

  test("invalid direct ack notes never consume the immutable review", () => withLedger((ledger, path) => {
    const entry = ledger.record(base);
    const before = readFileSync(path, "utf8");
    for (const note of ["\x00", "\x1b[31m", "\u009b2J", "bad\x7f", "bad\n", "\tbad", " ", "a".repeat(1025)]) {
      try {
        ledger.ack(entry.id, "operator", note);
        throw new Error("Invalid note accepted");
      } catch (error) {
        expect(error).toBeInstanceOf(DeputyLedgerError);
        expect(error).toMatchObject({ status: 400 });
      }
    }
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(ledger.ack(entry.id, "operator", "  Checked  ").reviewNote).toBe("Checked");
  }));

  test("a malformed review cannot consume the first real acknowledgement", () => withLedger((ledger, path) => {
    const entry = ledger.record(base);
    const bad = JSON.stringify({ type: "review", id: entry.id, at: null });
    writeFileSync(path, `${readFileSync(path, "utf8")}${bad}\n`);
    ledger.ack(entry.id, "operator");
    expect(new DeputyLedger({ path }).get(entry.id)).toMatchObject({ reviewedAt: 1_000, reviewedBy: "operator" });
  }));

  test("skips a torn line instead of losing the rest of the record", () => withLedger((ledger, path) => {
    ledger.record({ ...base, id: "dwy-a" });
    writeFileSync(path, `${readFileSync(path, "utf8")}{"type":"entry","entry":{"id"`, "utf8");
    ledger.record({ ...base, id: "dwy-b" });
    expect(ledger.list().map(entry => entry.id).sort()).toEqual(["dwy-a", "dwy-b"]);
  }));
});

describe("ledger entries from existing deputizations", () => {
  const record = { id: "permission-1", kind: "question", metadata: { permissionRequest: { invocationId: "inv", flightId: "flt" } } } as unknown as QuestionRecord;
  const log = (patch: Partial<PermissionDecisionLog>): PermissionDecisionLog =>
    ({ decision: "approved", requestId: "permission-1", record, answer: "once", via: "deputy", deputyId: "lead", delivered: true, reason: "safe build step", ...patch });

  test("a swarm lead's delivered once or deny becomes a permission_deputy entry", () => {
    expect(deputyLedgerEntryForPermission(log({}), id => id === "inv" ? "work-1" : undefined)).toEqual({
      id: "dwy-permission-permission-1", kind: "permission_deputy", actorId: "lead", subjectId: "permission-1",
      flightId: "flt", workId: "work-1", decision: "once", reversible: false,
      rationale: "Swarm lead lead approved once this permission request: safe build step",
    });
    expect(deputyLedgerEntryForPermission(log({ answer: "deny", decision: "denied" }))?.rationale).toContain("denied");
  });

  test("operator, watcher, undelivered and non-deputy answers are not decided without you", () => {
    expect(deputyLedgerEntryForPermission(log({ via: "web", deputyId: undefined }))).toBeNull();
    expect(deputyLedgerEntryForPermission(log({ via: "watcher", deputyId: undefined }))).toBeNull();
    expect(deputyLedgerEntryForPermission(log({ delivered: false }))).toBeNull();
    expect(deputyLedgerEntryForPermission(log({ answer: "project" }))).toBeNull();
    expect(deputyLedgerEntryForPermission(log({ decision: "asked", answer: undefined }))).toBeNull();
  });

  test("a lapsed default names the ask, its flight and the default it applied", () => {
    expect(deputyLedgerEntryForDefaultAction({ invocationId: "inv-9", flightId: "flt-9", defaultAction: "staging", actorId: "agent", workId: "work-9", deadline: 0 }))
      .toEqual({ id: "dwy-default-inv-9", kind: "default_action", actorId: "agent", subjectId: "inv-9", flightId: "flt-9", workId: "work-9",
        decision: "staging", reversible: false, rationale: "The answer window closed at 1970-01-01T00:00:00.000Z with no answer, so the ask went ahead with its default." });
  });
});

describe("role autonomy", () => {
  test("keeps runtime modes, maps template names, and fails closed on unknown values", () => {
    expect(parseRoleAutonomy("read")).toBe("read");
    expect(parseRoleAutonomy("propose")).toBe("propose");
    expect(parseRoleAutonomy("act")).toBe("act");
    expect(parseRoleAutonomy("observe-and-brief")).toBe("read");
    expect(parseRoleAutonomy("propose-and-wait")).toBe("propose");
    expect(parseRoleAutonomy("Propose_And_Wait")).toBe("propose");
    expect(parseRoleAutonomy("constructor")).toBe("read");
    expect(parseRoleAutonomy("act-freely")).toBe("read");
    expect(parseRoleAutonomy(undefined)).toBeUndefined();
    expect(parseRoleAutonomy("  ")).toBeUndefined();
  });

  test("a role whose limits use a template autonomy name keeps it after activation", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "scout-role-autonomy-"));
    try {
      for (const [slug, autonomy] of [["briefer", "observe-and-brief"], ["proposer", "propose-and-wait"], ["actor", "act"]] as const) {
        mkdirSync(join(rootDir, slug), { recursive: true });
        writeFileSync(join(rootDir, slug, "agent.json"), JSON.stringify({ slug, title: slug, scope: "repo.*" }), "utf8");
        writeFileSync(join(rootDir, slug, "limits.json"), JSON.stringify({ autonomy, maxRunning: 1 }), "utf8");
      }
      const store = openLocalEveRoleStore({ rootDir });
      expect((await store.activateRole("briefer"))?.limits?.autonomy).toBe("read");
      expect((await store.activateRole("proposer"))?.limits?.autonomy).toBe("propose");
      expect((await store.activateRole("actor"))?.limits).toMatchObject({ autonomy: "act", maxRunning: 1 });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MEMORY_PROPOSAL_SCHEMA, defaultMemoryProposalExpiry, validateProposalBatch, type MemoryProposal,
} from "@openscout/protocol";
import {
  MemoryStore, MemoryValidationError, listPendingMemoryProposals, memoryEntryFilePath, readMemoryProposalCandidates, runSupervisedDream,
} from "./index.js";

const now = Date.UTC(2026, 4, 20);
const day = 86_400_000;
const scope = "repo:demo";
let home: string;
let inbox: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dream-"));
  inbox = join(home, "memory", "proposals");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function candidate(id: string, fields: Partial<MemoryProposal> = {}): MemoryProposal {
  return {
    schema: MEMORY_PROPOSAL_SCHEMA, id, scope, kind: "promote_concept", title: "Guide", body: "Read first",
    evidence: [{ kind: "pr", ref: "42" }], generatedAt: now - day, expiresAt: now + day, ...fields,
  };
}

function clue(file: string, body: string, written = now, source = "task:1", clueScope = "project") {
  const root = join(home, "clues", "notes");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, file), [
    "---", "schema: scout.clue/v1", `scope: ${clueScope}`, "project: example.org/team/demo",
    `revision: ${"a".repeat(40)}`, "author: { harness: test }", `source: [${source}]`,
    `written: ${new Date(written).toISOString()}`, "---", body,
  ].join("\n"));
}

test("preview, listing and an empty write leave a missing home absent", () => {
  const options = { home: join(home, "missing"), scope, now };
  expect(runSupervisedDream({ ...options, candidates: [candidate("a")] })).toMatchObject({
    dryRun: true, written: false, outputPath: null, batch: { proposals: [candidate("a", { generatedAt: now })] },
  });
  expect(runSupervisedDream({ ...options, dryRun: false })).toMatchObject({ written: false, outputPath: null });
  expect(listPendingMemoryProposals(options).proposals).toEqual([]);
  expect(readdirSync(home)).toEqual([]);
});

test("clues respect owner, role, time, file and evidence boundaries", () => {
  clue("a.md", "First", now - day, "task:1, session:s, pr:7, commit:abc, record:x:y");
  clue("b.md", "Second");
  clue("old.md", "Old", now - 3 * day);
  clue("expired.md", "Expired", now - 7 * day);
  clue("future.md", "Future", now + 1);
  clue("large.md", "Large" + "a".repeat(65536));
  symlinkSync(join(home, "clues", "notes", "a.md"), join(home, "clues", "link.md"));
  for (const repo of [scope, "repo:team/demo"]) {
    const options = { home, scope: repo, now, windowDays: 2 };
    const result = runSupervisedDream(options);
    expect(runSupervisedDream(options)).toEqual(result);
    expect(result.skipped).toBe(0);
    expect(result.batch.proposals).toMatchObject([
      { kind: "keep_clue", scope: repo, body: "First", expiresAt: defaultMemoryProposalExpiry(now),
        evidence: [{ kind: "session", ref: "s" }, { kind: "pr", ref: "7" }, { kind: "commit", ref: "abc" }, { kind: "record", ref: "x:y" }] },
      { kind: "keep_clue", body: "Second", evidence: [{ kind: "record", ref: "clue:notes/b.md" }] },
    ]);
  }
  expect(runSupervisedDream({ home, scope: "repo:other/demo", now }).batch.proposals).toEqual([]);
  expect(runSupervisedDream({ home, scope, now }).batch.proposals).toHaveLength(3);
  clue("role.md", "Reviewer", now, "task:2", "role:reviewer");
  expect(runSupervisedDream({ home, scope: "role:reviewer", now }).batch.proposals).toMatchObject([{ body: "Reviewer" }]);
  expect(runSupervisedDream({ home, scope: "room:reviewer", now }).batch.proposals).toEqual([]);
  expect(readdirSync(home)).toEqual(["clues"]);
});

test("dream respects scoped removals for 14 days before spending proposal slots", () => {
  const store = new MemoryStore({ env: { OPENSCOUT_HOME: home }, now: () => now });
  try {
    store.forget(store.put({ scope, title: "Guide", body: "Read first" }).id);
    const old = store.put({ scope, title: "Old", body: "Old" });
    store.supersede(old.id, { title: "New", body: "New" });
  } finally {
    store.close();
  }
  clue("old.md", "Old");
  expect(runSupervisedDream({ home, scope, now, dryRun: false })).toMatchObject({ skipped: 1, written: false });
  expect(existsSync(inbox)).toBe(false);
  const later = now + 14 * day;
  const removed = candidate("different-id", { title: " GUIDE ", body: "read  FIRST", expiresAt: later + day });
  const options = { home, scope, now: later - 1, maxProposals: 1 };
  const changed = candidate("changed", { body: "Read second", expiresAt: later + day });
  expect(runSupervisedDream({ ...options, candidates: [removed, changed] }).batch.proposals.map(p => p.id)).toEqual(["changed"]);
  expect(runSupervisedDream({ ...options, now: later, candidates: [removed] }).skipped).toBe(0);
  const other = "repo:elsewhere";
  expect(runSupervisedDream({ ...options, scope: other, candidates: [{ ...removed, scope: other }] }).skipped).toBe(0);
});

test("mine active signals without touching Markdown, legacy files or the on-disk cache", () => {
  const env = { OPENSCOUT_HOME: home };
  const store = new MemoryStore({ env, now: () => now });
  const memory = store.dir!;
  const repo = "repo:team/demo";
  const note = { scope: repo, title: "Guide", body: "Read first" };
  const ttl = store.put({ ...note, title: "Soon", ttlAt: now + 2 * day, body: "a" + "🌏".repeat(600) });
  const sourced = store.put({ ...note, title: "Receipt", trust: "receipt", sourceRef: "commit:abc" });
  store.put({ ...note, scope, trust: "inferred", sourceRef: "session:s" });
  store.put({ ...note, title: "Too late", ttlAt: now });
  store.put({ ...note, title: "Later", ttlAt: now + 2 * day + 1 });
  store.put({ ...note, title: "No source", trust: "receipt" });
  store.put({ ...note, trust: "inferred", sourceRef: "session:s", pinned: true });
  store.close();
  const legacy = join(memory, "memory.sqlite");
  writeFileSync(legacy, "not a database");
  const files = [legacy, store.path, memoryEntryFilePath(memory, repo, ttl.id), memoryEntryFilePath(memory, repo, sourced.id)];
  const snapshot = () => files.map((f) => [statSync(f).mtimeMs, readFileSync(f)]);
  const before = snapshot();
  const { batch, outputPath } = runSupervisedDream({ env, now, scope: repo, dryRun: false });
  expect(validateProposalBatch(batch)).toEqual({ ok: true });
  expect(batch.proposals).toHaveLength(2);
  const soon = batch.proposals.find((p) => p.title === "Soon")!;
  expect(soon.kind).toBe("promote_concept");
  expect(Buffer.byteLength(soon.body)).toBe(2045);
  expect(soon.body).not.toContain("�");
  expect(batch.proposals.find((p) => p.title === "Receipt")!.evidence).toEqual([
    { kind: "record", ref: `memory:${sourced.id}` }, { kind: "commit", ref: "abc" },
  ]);
  expect(runSupervisedDream({ env, now, scope }).batch.proposals).toMatchObject([{ kind: "promote_concept", scope }]);
  const pinned = candidate("p", { scope: repo, title: " GUIDE ", body: "read   FIRST" });
  expect(runSupervisedDream({ env, now, scope: repo, candidates: [pinned] }).skipped).toBe(1);
  expect(snapshot()).toEqual(before);
  expect(readdirSync(inbox)).toEqual([batch.runId + ".json"]);
  expect(statSync(outputPath!).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(outputPath!, "utf8"))).toEqual(batch);
});

test("hand-edited entries skip blank bodies and deduplicate on the emitted UTF-8 prefix", () => {
  const store = new MemoryStore({ memoryDir: join(home, "memory"), now: () => now });
  const note = { scope, title: "Guide", body: "Read first", ttlAt: now + day };
  const blank = store.put(note);
  const long = store.put({ ...note, title: "Long" });
  store.close();
  const file = (id: string) => memoryEntryFilePath(store.dir!, scope, id);
  writeFileSync(file(blank.id), readFileSync(file(blank.id), "utf8").replace(note.body, "   "));
  const title = "x" + "🌏".repeat(127);
  const body = "b".repeat(2048);
  const text = readFileSync(file(long.id), "utf8").replace('"Long"', JSON.stringify(title + "🌏"));
  writeFileSync(file(long.id), text.replace(note.body, body + "first"));
  const options = { home, scope, now, dryRun: false };
  expect(runSupervisedDream(options).batch.proposals).toMatchObject([{ title, body }]);
  writeFileSync(file(long.id), text.replace(note.body, body + "second"));
  expect(runSupervisedDream(options)).toMatchObject({ skipped: 1, written: false });
});

test("reject unknown own keys in supplied drafts and skip the entire affected inbox file", () => {
  mkdirSync(inbox, { recursive: true });
  const path = join(inbox, "input.json");
  const item = candidate("draft");
  const batch = { schema: MEMORY_PROPOSAL_SCHEMA, runId: "test", generatedAt: now, proposals: [item] };
  const polluted = { ...item, ["__proto__"]: { verdict: "promote" } };
  for (const input of [
    polluted, { ...item, verdict: "discard" }, { ...item, proposals: null },
    { ...batch, extra: true }, { ...batch, ["__proto__"]: {} },
    { ...batch, proposals: [item, { ...candidate("second"), constructor: "bad" }] },
    { ...item, evidence: [{ ...item.evidence[0], extra: true }] },
    { ...item, evidence: [{ ...item.evidence[0], ["__proto__"]: {} }] },
  ]) {
    writeFileSync(path, JSON.stringify(input));
    expect(() => readMemoryProposalCandidates(path)).toThrow(/unknown fields/);
    expect(listPendingMemoryProposals({ home, now })).toMatchObject({ proposals: [], skipped: 1 });
  }
  writeFileSync(path, JSON.stringify([item, polluted]));
  expect(() => readMemoryProposalCandidates(path)).toThrow(/unknown fields/);
});

test("pending, ambiguous and decided IDs stay reserved across all scopes", () => {
  const options = { home, now, scope, dryRun: false, runId: "first" };
  const candidates = [candidate("z"), candidate("b"), candidate("a"), candidate("soon", { expiresAt: now + 1 })];
  runSupervisedDream({ ...options, candidates });
  const file = (id: string) => join(inbox, id + ".json");
  writeFileSync(file("duplicate"), JSON.stringify(candidate("b", { scope: "room:x" })));
  writeFileSync(file("expired"), JSON.stringify(candidate("old", { expiresAt: now })));
  mkdirSync(join(inbox, "resolved"));
  const receipt = createHash("sha256").update("decided").digest("hex") + ".json";
  writeFileSync(join(inbox, "resolved", receipt), "{}");
  writeFileSync(file("decided"), JSON.stringify(candidate("decided")));
  writeFileSync(file(".hidden"), JSON.stringify(candidate("hidden")));
  symlinkSync(file("first"), file("link"));
  mkdirSync(file("directory"));
  writeFileSync(file("broken"), "{");
  writeFileSync(file("large"), JSON.stringify(candidate("large", { title: "a".repeat(262144) })));
  const listed = listPendingMemoryProposals({ home, now, scope });
  expect(listed.proposals.map((p) => p.id)).toEqual(["soon", "a", "z"]);
  expect(listed.skipped).toBe(8);
  expect(listPendingMemoryProposals({ home, now, scope: "room:x" }).proposals).toEqual([]);
  rmSync(file("decided"));
  expect(runSupervisedDream({ ...options, candidates: [...candidates, candidate("decided")] }))
    .toMatchObject({ skipped: 5, written: false, outputPath: null });
  const before = readFileSync(file("first"));
  expect(() => runSupervisedDream({ ...options, candidates: [candidate("new")] })).toThrow(/already exists/);
  expect(() => runSupervisedDream({ ...options, runId: "link", candidates: [candidate("new")] })).toThrow(/already exists/);
  expect(lstatSync(file("link")).isSymbolicLink()).toBe(true);
  expect(readFileSync(file("first"))).toEqual(before);
  expect(existsSync(join(inbox, ".dream.tmp"))).toBe(false);
});

test("validate all inputs before writing, even beyond the limit", () => {
  const candidates = Array.from({ length: 10 }, (_, id) => candidate(String(id), { expiresAt: now + 30 * day }));
  const options = { home, now, scope, candidates: [candidate("expired", { expiresAt: now }), candidates[0], ...candidates] };
  const { batch, skipped } = runSupervisedDream(options);
  expect(batch.proposals.map((p) => p.id)).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
  expect(batch.proposals[0].expiresAt).toBe(defaultMemoryProposalExpiry(now));
  expect(skipped).toBe(5);
  expect(validateProposalBatch(batch).ok).toBe(true);
  for (const bad of [
    { ...candidate("x"), prototype: {} }, Object.create(candidate("x")),
    Object.defineProperty(candidate("x"), "extra", { value: true }),
    { ...candidate("x"), [Symbol("extra")]: true },
    candidate("x", { targetFile: "../escape" }), candidate("x", { patch: "a".repeat(65537), targetFile: "guide.md" }),
    candidate("x", { evidence: [] }), candidate("x", { scope: "role:other" }), candidate("x", { body: "é".repeat(1025) }),
  ]) {
    expect(() => runSupervisedDream({ ...options, candidates: [...candidates, bad], dryRun: false })).toThrow(MemoryValidationError);
  }
  for (const bad of [
    { scope: "operator" }, { scope: "project:demo" }, { now: -1 }, { now: Infinity }, { now: 1.2 },
    { maxProposals: 0 }, { maxProposals: 8 }, { windowDays: 91 }, { windowDays: 0 }, { runId: "../escape" },
  ]) expect(() => runSupervisedDream({ ...options, ...bad })).toThrow(MemoryValidationError);
  expect(() => listPendingMemoryProposals({ home, scope: "operator" })).toThrow(MemoryValidationError);
  expect(readdirSync(home)).toEqual([]);
});

test("reject links and non-directories along the inbox path", () => {
  const options = { home, now, scope, candidates: [candidate("a")], dryRun: false };
  for (const path of [join(home, "memory"), inbox, join(inbox, "resolved")]) {
    symlinkSync(home, path);
    expect(() => runSupervisedDream(options)).toThrow(/directory/);
    rmSync(path);
    writeFileSync(path, "");
    expect(() => runSupervisedDream(options)).toThrow(/directory/);
    rmSync(path);
    mkdirSync(path);
  }
});

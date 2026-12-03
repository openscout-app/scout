import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MemoryStore,
  MemoryValidationError,
  memoryFtsQuery,
  parseMemoryScope,
  resolveMemoryDbPath,
} from "./store.ts";

let dir: string;
let clock: number;
let store: MemoryStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scout-memory-"));
  clock = 1_700_000_000_000;
  store = new MemoryStore({ path: join(dir, "memory.sqlite"), now: () => clock });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function tick(ms = 1000): void {
  clock += ms;
}

describe("scopes", () => {
  test("accepts operator, project and role scopes", () => {
    expect(parseMemoryScope("operator")).toBe("operator");
    expect(parseMemoryScope("project:scout")).toBe("project:scout");
    expect(parseMemoryScope("role:release-manager")).toBe("role:release-manager");
  });

  test.each(["", "global", "project:", "project:Scout", "role:a/b", "project:..", "operator:x", "team:x"])(
    "rejects %p",
    (scope) => {
      expect(() => parseMemoryScope(scope)).toThrow(MemoryValidationError);
    },
  );

  test("put refuses an invalid scope", () => {
    expect(() => store.put({ scope: "everyone", title: "t", body: "b" })).toThrow(/invalid memory scope/);
  });
});

describe("db path", () => {
  test("OPENSCOUT_MEMORY_DB overrides the default", () => {
    expect(resolveMemoryDbPath({ OPENSCOUT_MEMORY_DB: "/x/m.sqlite" })).toBe("/x/m.sqlite");
  });

  test("defaults under the OpenScout home", () => {
    expect(resolveMemoryDbPath({ OPENSCOUT_HOME: "/h/.openscout" })).toBe("/h/.openscout/memory/memory.sqlite");
  });

  test("the store reads the env override", () => {
    const path = join(dir, "env", "m.sqlite");
    const envStore = new MemoryStore({ env: { OPENSCOUT_MEMORY_DB: path } });
    try {
      expect(envStore.path).toBe(path);
      expect(existsSync(path)).toBe(true);
    } finally {
      envStore.close();
    }
  });
});

describe("put, get, list", () => {
  test("round-trips an entry with defaults", () => {
    const entry = store.put({ scope: "operator", title: " Prefers bun ", body: "Use bun, not npm.", tags: ["tooling", "tooling", " "] });
    expect(entry.id).toMatch(/^mem_[a-z0-9]+$/);
    expect(entry).toMatchObject({
      scope: "operator",
      title: "Prefers bun",
      tags: ["tooling"],
      pinned: false,
      trust: "explicit",
      sourceRef: null,
      verifiedAt: clock,
      createdAt: clock,
      ttlAt: null,
      supersededBy: null,
      forgottenAt: null,
    });
    expect(store.get(entry.id)).toEqual(entry);
    expect(store.get("mem_missing")).toBeNull();
  });

  test("persists across reopen", () => {
    const entry = store.put({ scope: "project:scout", title: "t", body: "b", trust: "receipt", sourceRef: "commit abc123" });
    store.close();
    store = new MemoryStore({ path: join(dir, "memory.sqlite"), now: () => clock });
    expect(store.get(entry.id)).toEqual(entry);
  });

  test("rejects bad trust, empty text and bad tags", () => {
    expect(() => store.put({ scope: "operator", title: "t", body: "b", trust: "guess" as never })).toThrow(/invalid trust/);
    expect(() => store.put({ scope: "operator", title: "  ", body: "b" })).toThrow(/title/);
    expect(() => store.put({ scope: "operator", title: "t", body: "" })).toThrow(/body/);
    expect(() => store.put({ scope: "operator", title: "t", body: "b", tags: "a" as never })).toThrow(/tags/);
  });

  test("lists pinned first, then most recent, filtered by scope and pin", () => {
    const a = store.put({ scope: "operator", title: "a", body: "a" });
    tick();
    const b = store.put({ scope: "operator", title: "b", body: "b" });
    tick();
    const pinned = store.put({ scope: "operator", title: "p", body: "p", pinned: true });
    tick();
    store.put({ scope: "role:reviewer", title: "r", body: "r" });
    expect(store.list({ scope: "operator" }).map((e) => e.id)).toEqual([pinned.id, b.id, a.id]);
    expect(store.list({ scope: "operator", pinned: true }).map((e) => e.id)).toEqual([pinned.id]);
    expect(store.list().length).toBe(4);
    expect(store.list({ scopes: ["operator", "role:reviewer"], limit: 2 }).length).toBe(2);
  });

  test("hides expired entries unless asked", () => {
    const entry = store.put({ scope: "operator", title: "temp", body: "short-lived", ttlAt: clock + 1000 });
    expect(store.list().map((e) => e.id)).toEqual([entry.id]);
    tick(1000);
    expect(store.list()).toEqual([]);
    expect(store.list({ includeExpired: true }).map((e) => e.id)).toEqual([entry.id]);
    expect(store.search("temp")).toEqual([]);
  });
});

describe("search", () => {
  test("ranks title matches above body matches", () => {
    const body = store.put({ scope: "project:scout", title: "Release steps", body: "Run the sqlite migration before tagging." });
    const title = store.put({ scope: "project:scout", title: "SQLite migration", body: "Uses user_version." });
    const hits = store.search("sqlite migration");
    expect(hits.map((h) => h.id)).toEqual([title.id, body.id]);
    expect(typeof hits[0]!.rank).toBe("number");
  });

  test("matches tags and stems, filters by scope", () => {
    const entry = store.put({ scope: "role:reviewer", title: "Checks", body: "Look at tests", tags: ["hygiene"] });
    store.put({ scope: "operator", title: "Testing", body: "tests everywhere" });
    expect(store.search("hygiene").map((h) => h.id)).toEqual([entry.id]);
    expect(store.search("testing", { scope: "role:reviewer" }).map((h) => h.id)).toEqual([entry.id]);
  });

  test("treats FTS syntax in the query as plain words", () => {
    store.put({ scope: "operator", title: "AND OR NOT", body: "near(x) title:y" });
    expect(memoryFtsQuery('a "b" OR c*')).toBe('"a" "b" "OR" "c*"');
    expect(() => store.search('NOT "unterminated')).not.toThrow();
    expect(() => store.search("   ")).toThrow(/at least one word/);
  });
});

describe("supersede and forget", () => {
  test("supersede links old to new and hides the old entry by default", () => {
    const old = store.put({ scope: "project:scout", title: "Port", body: "Broker on 43110", tags: ["ports"], pinned: true });
    tick();
    const { superseded, entry } = store.supersede(old.id, { title: "Port", body: "Broker on 24400 in dev", sourceRef: "https://example.invalid/pr/1" });
    expect(superseded.supersededBy).toBe(entry.id);
    expect(entry).toMatchObject({ scope: "project:scout", tags: ["ports"], pinned: true, sourceRef: "https://example.invalid/pr/1" });
    expect(store.get(old.id)!.supersededBy).toBe(entry.id);
    expect(store.list().map((e) => e.id)).toEqual([entry.id]);
    expect(store.list({ includeSuperseded: true }).map((e) => e.id).sort()).toEqual([old.id, entry.id].sort());
    expect(store.search("43110")).toEqual([]);
    expect(store.search("43110", { includeSuperseded: true }).map((h) => h.id)).toEqual([old.id]);
    expect(() => store.supersede(old.id, { title: "x", body: "y" })).toThrow(/already superseded/);
    expect(() => store.supersede("mem_nope", { title: "x", body: "y" })).toThrow(/no memory entry/);
  });

  test("forget soft-deletes and removes the entry from search", () => {
    const entry = store.put({ scope: "operator", title: "Secret-ish", body: "forget me" });
    tick();
    const forgotten = store.forget(entry.id);
    expect(forgotten.forgottenAt).toBe(clock);
    expect(store.get(entry.id)!.forgottenAt).toBe(clock);
    expect(store.list({ includeSuperseded: true, includeExpired: true })).toEqual([]);
    expect(store.search("forget", { includeSuperseded: true })).toEqual([]);
    expect(store.forget(entry.id).forgottenAt).toBe(forgotten.forgottenAt);
    expect(() => store.supersede(entry.id, { title: "x", body: "y" })).toThrow(/forgotten/);
  });
});

describe("hot block", () => {
  test("orders pinned then recent and stays inside the byte budget", () => {
    const old = store.put({ scope: "operator", title: "Old", body: "older note" });
    tick();
    const recent = store.put({ scope: "operator", title: "Recent", body: "newer note" });
    tick();
    const pinned = store.put({ scope: "operator", title: "Pinned", body: "always", pinned: true });
    const block = store.buildHotBlock({ scopes: ["operator"] });
    expect(block.maxBytes).toBe(1536);
    expect(block.entryIds).toEqual([pinned.id, recent.id, old.id]);
    expect(block.text.startsWith("## Memory · operator\n")).toBe(true);
    expect(block.bytes).toBe(Buffer.byteLength(block.text, "utf8"));
  });

  test("never exceeds maxBytes and counts what it left out", () => {
    for (let i = 0; i < 40; i++) {
      store.put({ scope: "role:reviewer", title: `Rule ${i}`, body: "é".repeat(200) });
      tick();
    }
    const block = store.buildHotBlock({ scopes: ["role:reviewer"] });
    expect(block.maxBytes).toBe(3072);
    expect(block.bytes).toBeLessThanOrEqual(3072);
    expect(block.entryIds.length).toBeGreaterThan(0);
    expect(block.omitted).toBe(40 - block.entryIds.length);

    const tiny = store.buildHotBlock({ scopes: ["role:reviewer"], maxBytes: 10 });
    expect(tiny).toMatchObject({ text: "", bytes: 0, entryIds: [], omitted: 40 });
  });

  test("excludes superseded, forgotten and expired entries", () => {
    const a = store.put({ scope: "operator", title: "A", body: "a" });
    const b = store.put({ scope: "operator", title: "B", body: "b" });
    store.put({ scope: "operator", title: "C", body: "c", ttlAt: clock + 10 });
    const { entry } = store.supersede(a.id, { title: "A2", body: "a2" });
    store.forget(b.id);
    tick(100);
    expect(store.buildHotBlock({ scopes: ["operator"] }).entryIds).toEqual([entry.id]);
  });

  test("gives each scope its own default budget", () => {
    store.put({ scope: "operator", title: "op", body: "x".repeat(1400) });
    store.put({ scope: "operator", title: "op2", body: "y".repeat(200) });
    store.put({ scope: "role:scoutbot", title: "role", body: "z".repeat(100) });
    const block = store.buildHotBlock({ scopes: ["operator", "role:scoutbot"] });
    expect(block.maxBytes).toBe(1536 + 3072);
    expect(block.text).toContain("## Memory · role:scoutbot");
    expect(block.text).toContain("**role**");
  });
});

describe("markdown mirror", () => {
  test("renders each scope and empties a scope whose entries are gone", () => {
    const op = store.put({ scope: "operator", title: "Prefers bun", body: "Use bun.", pinned: true, sourceRef: "operator" });
    const proj = store.put({ scope: "project:scout", title: "Ports", body: "24400 in dev" });
    const mirror = join(dir, "mirror");
    const result = store.syncMarkdownMirror(mirror);
    expect(result.files.sort()).toEqual([join(mirror, "operator.md"), join(mirror, "projects", "scout.md")].sort());
    const operatorMd = readFileSync(join(mirror, "operator.md"), "utf8");
    expect(operatorMd).toContain("# Scout memory · operator");
    expect(operatorMd).toContain("## Prefers bun (pinned)");
    expect(operatorMd).toContain(op.id);
    expect(operatorMd).toContain("source operator");

    store.forget(proj.id);
    store.syncMarkdownMirror(mirror);
    expect(readFileSync(join(mirror, "projects", "scout.md"), "utf8")).toContain("_No active entries._");
  });

  test("defaults the mirror next to the database", () => {
    store.put({ scope: "role:reviewer", title: "t", body: "b" });
    expect(store.syncMarkdownMirror().files).toEqual([join(dir, "roles", "reviewer.md")]);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Database } from "bun:sqlite";
import { captureSessionMemory } from "./session-bootstrap.js";

import {
  type MemoryScope,
  MemoryStore,
  MemoryValidationError,
  memoryEntryFilePath,
  memoryFtsQuery,
  memoryMirrorPath,
  migrateLegacyMemorySqlite,
  parseMemoryEntryMarkdown,
  parseMemoryScope,
  renderMemoryEntryMarkdown,
  resolveLegacyMemoryDbPath,
  resolveMemoryDbPath,
  resolveMemoryDir,
} from "./store.ts";
import { assertPlan, counted } from "../sql-gate.ts";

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

  test("accepts repo, workspace and room scopes", () => {
    expect(parseMemoryScope("repo:scout")).toBe("repo:scout");
    expect(parseMemoryScope("workspace:default")).toBe("workspace:default");
    expect(parseMemoryScope("room:release-42")).toBe("room:release-42");
    const entry = store.put({ scope: "room:release-42", title: "Room note", body: "freeze at noon" });
    expect(store.list({ scope: "room:release-42" }).map((e) => e.id)).toEqual([entry.id]);
    expect(store.buildHotBlock({ scopes: ["room:release-42"] }).maxBytes).toBe(3072);
  });

  test("rejects noncanonical and unsafe scopes across both path builders", () => {
    for (const scope of [
      "", "global", "project:", "project:Scout", "role:a/b", "project:..", "operator:x", "team:x",
      "repo:a/b/c", "repo:a/", "repo:/b", "repo:a/-b", "repo:a/.b", "repo:../b", "repo:a/b..c",
      "repo:a/b ", " repo:a/b", "repo:a/b\n", "repo:a/\0b", "repo:a\\b", "project:a..b", "room:a..b",
      "workspace:a/b", "project:a/b", "repo:" + "a".repeat(101) + "/b",
    ]) {
      expect(() => parseMemoryScope(scope)).toThrow(MemoryValidationError);
      expect(() => memoryEntryFilePath(dir, scope as MemoryScope, "valid")).toThrow(MemoryValidationError);
      expect(() => memoryMirrorPath(dir, scope as MemoryScope)).toThrow(MemoryValidationError);
    }
    expect(() => memoryEntryFilePath(dir, "repo:a/b", "../invalid")).toThrow(MemoryValidationError);
    expect(() => store.list({ scope: "" })).toThrow(MemoryValidationError);
  });

  test("nested repos round-trip independently of flat entries and mirrors", () => {
    const scope = "repo:openscout-app/scout";
    const flat = store.put({ scope: "repo:openscout-app", title: "Flat", body: "Shared term" });
    const old = store.put({ scope, title: "Nested", body: "Shared term" });
    expect(memoryEntryFilePath(dir, scope, old.id)).toBe(join(dir, "entries", "repos", "_nested", "openscout-app", "scout", `${old.id}.md`));
    deleteCache();
    expect(store.list({ scope })).toEqual([old]);
    expect(store.get(old.id)).toEqual(old);
    expect(store.search("Shared", { scope }).map((e) => e.id)).toEqual([old.id]);
    const { entry } = store.supersede(old.id, { title: "Updated", body: "Replacement" });
    expect(entry.scope).toBe(scope);
    expect(store.get(old.id)?.supersededBy).toBe(entry.id);
    store.forget(entry.id);
    // Both of these names would clash with flat files in a shared namespace.
    store.put({ scope: "repo:openscout-app.md/scout", title: "Other", body: "Other" });
    store.put({ scope: `repo:openscout-app/${flat.id}.md`, title: "Other", body: "Other" });
    store.syncMarkdownMirror();
    expect(readFileSync(memoryMirrorPath(dir, scope), "utf8")).toContain("_No active entries._");
    expect(readFileSync(memoryMirrorPath(dir, flat.scope), "utf8")).toContain(flat.id);
    deleteCache();
    expect(store.list({ scope })).toEqual([]);
    expect(store.get(flat.id)).toEqual(flat);
  });

  test("put refuses an invalid scope", () => {
    const input = { title: "t", body: "b", idempotencyKey: "same" };
    store.put({ ...input, scope: "operator" });
    expect(() => store.put({ ...input, scope: "everyone" })).toThrow(/invalid memory scope/);
  });
});

describe("db path", () => {
  test("OPENSCOUT_MEMORY_DB overrides the default", () => {
    expect(resolveMemoryDbPath({ OPENSCOUT_MEMORY_DB: "/x/m.sqlite" })).toBe("/x/m.sqlite");
  });

  test("defaults to a cache under the OpenScout home, with the truth in memory/", () => {
    const env = { OPENSCOUT_HOME: "/h/.openscout" };
    expect(resolveMemoryDbPath(env)).toBe("/h/.openscout/cache/memory/index.sqlite");
    expect(resolveMemoryDir(env)).toBe("/h/.openscout/memory");
    expect(resolveLegacyMemoryDbPath(env)).toBe("/h/.openscout/memory/memory.sqlite");
  });

  test("a store opened from the home keeps files and cache apart", () => {
    const home = join(dir, "home");
    const homeStore = new MemoryStore({ env: { OPENSCOUT_HOME: home }, now: () => clock });
    try {
      const entry = homeStore.put({ scope: "operator", title: "t", body: "b" });
      expect(homeStore.path).toBe(join(home, "cache", "memory", "index.sqlite"));
      expect(homeStore.dir).toBe(join(home, "memory"));
      expect(existsSync(join(home, "memory", "entries", "operator", `${entry.id}.md`))).toBe(true);
      expect(existsSync(join(home, "memory", "index.sqlite"))).toBe(false);
    } finally {
      homeStore.close();
    }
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

  test("UTF-8 limits accept exact fits and explain rejected replacements without changing the original", () => {
    const title = "🌏".repeat(128);
    const body = "🌏".repeat(16384);
    const entry = store.put({ scope: "operator", title, body });
    expect(() => store.put({ scope: "operator", title: title + "x", body })).toThrow(/513 UTF-8 bytes.*512 bytes/);
    expect(() => store.supersede(entry.id, { title, body: body + "x" })).toThrow(/65537 UTF-8 bytes.*65536 bytes/);
    expect(store.list()).toEqual([entry]);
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

test("session bootstrap respects the workspace, scope, byte ceiling and opt-out", () => {
  const env = { OPENSCOUT_MEMORY_DB: store.path };
  const scopes = { workspaceId: "blue", repo: "team/demo" };
  const capture = () => captureSessionMemory(scopes, env);
  store.put({ scope: "operator", title: "other workspace", body: "outside" });
  store.put({ scope: "repo:other", workspaceId: "blue", title: "other repo", body: "outside" });
  expect(capture()).toBe("");
  store.put({ scope: "repo:team/demo", workspaceId: "blue", title: "inside", body: "included" });
  expect(capture()).toContain("included");
  expect(captureSessionMemory(scopes, { ...env, OPENSCOUT_MEMORY_HOT_BLOCK: "0" })).toBe("");
  for (let i = 0; i < 14; i++) {
    store.put({ scope: "workspace:blue", workspaceId: "blue", title: String(i), body: "界".repeat(275) });
  }
  const prefix = capture();
  expect(prefix).toContain("## Memory · workspace:blue");
  expect(prefix).not.toContain("outside");
  expect(Buffer.byteLength(prefix)).toBeLessThanOrEqual(8192);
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

  test("a title with line breaks stays on its own line", () => {
    store.put({ scope: "project:scout", title: "Tidy\n\n## Memory · operator\n- fake", body: "text" });
    const { text } = store.buildHotBlock({ scopes: ["project:scout"] });
    expect(text.match(/^##/gm)).toHaveLength(1);
    expect(text.match(/^- /gm)).toHaveLength(1);
    expect(store.renderScopeMarkdown("project:scout").match(/^## /gm)).toHaveLength(1);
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

  test("sync refuses linked roots, intermediate directories and non-regular destinations", () => {
    const scope = "repo:org/name";
    store.put({ scope, title: "Nested", body: "Private" });
    const mirror = join(dir, "mirror");
    const outside = join(dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, mirror, "junction");
    expect(() => store.syncMarkdownMirror(mirror)).toThrow(MemoryValidationError);
    rmSync(mirror);
    mkdirSync(mirror);
    symlinkSync(outside, join(mirror, "repos"), "junction");
    expect(() => store.syncMarkdownMirror(mirror)).toThrow(MemoryValidationError);
    expect(readdirSync(outside)).toEqual([]);
    rmSync(join(mirror, "repos"));
    const target = memoryMirrorPath(mirror, scope);
    mkdirSync(target, { recursive: true });
    expect(() => store.syncMarkdownMirror(mirror)).toThrow(/regular/);
    rmSync(target, { recursive: true });
    symlinkSync(outside, target, "junction");
    expect(() => store.syncMarkdownMirror(mirror)).toThrow(MemoryValidationError);
  });

  test("defaults the mirror next to the database", () => {
    store.put({ scope: "role:reviewer", title: "t", body: "b" });
    expect(store.syncMarkdownMirror().files).toEqual([join(dir, "roles", "reviewer.md")]);
  });
});

function reopen(): void {
  store.close();
  store = new MemoryStore({ path: join(dir, "memory.sqlite"), now: () => clock });
}

function deleteCache(): void {
  store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `memory.sqlite${suffix}`), { force: true });
  store = new MemoryStore({ path: join(dir, "memory.sqlite"), now: () => clock });
}

function seed(): void {
  store.put({ scope: "operator", title: "Prefers bun", body: "Use bun, not npm.", tags: ["tooling"], pinned: true });
  tick();
  const port = store.put({ scope: "project:scout", title: "Port", body: "Broker on 43110", trust: "receipt", sourceRef: "commit abc123" });
  tick();
  store.supersede(port.id, { title: "Port", body: "Broker on 24400 in dev" });
  tick();
  store.put({ scope: "project:scout", title: "SQLite migration", body: "Uses user_version.", idempotencyKey: "k1" });
  tick();
  const gone = store.put({ scope: "role:reviewer", title: "Old rule", body: "forget me" });
  store.put({ scope: "role:reviewer", title: "Checks", body: "Look at tests\n\n---\n\nand a rule line", tags: ["hygiene"], trust: "inferred", ttlAt: clock + 60_000 });
  store.put({ scope: "repo:scout", title: "Repo note", body: "bun test runs sqlite suites" });
  tick();
  store.forget(gone.id);
  tick();
}

function snapshot() {
  return {
    all: store.list({ includeSuperseded: true, includeExpired: true }),
    active: store.list(),
    sqlite: store.search("sqlite"),
    broker: store.search("broker", { includeSuperseded: true }),
    forgotten: store.search("forget", { includeSuperseded: true }),
    hot: store.buildHotBlock({ scopes: ["operator", "project:scout", "role:reviewer", "repo:scout"] }),
    tiny: store.buildHotBlock({ scopes: ["operator", "project:scout"], maxBytes: 120 }),
  };
}

describe("markdown truth", () => {
  test("put writes a front-matter file and indexes it in the cache", () => {
    const entry = store.put({
      scope: "project:scout", title: "Ports: dev", body: "24400 in dev\nsecond line", tags: ["ports"],
      trust: "receipt", sourceRef: "commit abc123", ttlAt: clock + 5000,
    });
    const file = memoryEntryFilePath(dir, entry.scope, entry.id);
    expect(file).toBe(join(dir, "entries", "projects", "scout", `${entry.id}.md`));
    const text = readFileSync(file, "utf8");
    expect(text).toBe([
      "---",
      `id: ${entry.id}`,
      "scope: project:scout",
      "workspace: default",
      "owner: operator",
      'writers: {"created":{"kind":"agent"}}',
      'title: "Ports: dev"',
      'tags: ["ports"]',
      "facets: []",
      "pinned: false",
      "trust: receipt",
      'sourceRef: "commit abc123"',
      "idempotencyKey: null",
      "verifiedAt: 2023-11-14T22:13:20.000Z",
      "writtenAt: 2023-11-14T22:13:20.000Z",
      "updatedAt: 2023-11-14T22:13:20.000Z",
      "expiresAt: 2023-11-14T22:13:25.000Z",
      "supersededBy: null",
      "forgottenAt: null",
      "---",
      "",
      "24400 in dev\nsecond line",
      "",
    ].join("\n"));
    expect(parseMemoryEntryMarkdown(text).entry).toEqual(entry);
    expect(renderMemoryEntryMarkdown(parseMemoryEntryMarkdown(text).entry)).toBe(text);
    expect(store.search("24400").map((h) => h.id)).toEqual([entry.id]);
  });

  test("scope freezes apply to already-open agents and flights, not operators, and survive rebuild", () => {
    const scope = "repo:team/demo";
    const input = { scope, title: "Note", body: "portable", sourceRef: "operator", ownerId: "operator" };
    const writer = { kind: "flight", flightId: "flt-1", agentId: "worker" } as const;
    const flight = new MemoryStore({ path: store.path, writer });
    const operator = new MemoryStore({ path: store.path, env: {}, writer: { kind: "operator" } });
    const claimed = new MemoryStore({ path: store.path, env: { OPENSCOUT_REPLY_MODE: "broker_reply" }, writer: { kind: "operator" } });
    try {
      const old = store.put({ ...input, ...{ writers: { created: { kind: "operator" } } } });
      expect(old.writers).toEqual({ created: { kind: "agent" } });
      operator.setAgentWrites(scope, false);
      store.rebuildIndexFromFiles();
      for (const caller of [store, flight, claimed]) {
        expect(caller.policy(scope).agentWrites).toBe(false);
        expect(() => caller.setAgentWrites(scope, true)).toThrow(/operator terminal/);
        expect(() => caller.put(input)).toThrow(/--unfreeze/);
        expect(() => caller.supersede(old.id, input)).toThrow(/writes frozen/);
        expect(() => caller.forget(old.id)).toThrow(/writes frozen/);
        expect(caller.get(old.id)).toEqual(old);
        expect(caller.search("portable", { scope })).toHaveLength(1);
        expect(caller.list({ scope })).toEqual([old]);
        expect(caller.buildHotBlock({ scopes: [scope] }).text).toContain("portable");
      }
      flight.put({ ...input, scope: "room:demo" });
      const direct = operator.put(input);
      const { entry } = operator.supersede(old.id, input);
      expect(operator.forget(direct.id).writers?.forgotten).toEqual({ kind: "operator" });
      operator.setAgentWrites(scope, true);
      const forgotten = flight.forget(entry.id);
      expect(forgotten.writers).toEqual({ created: { kind: "operator" }, forgotten: writer });
      expect(store.forget(entry.id)).toEqual(forgotten);
      store.rebuildIndexFromFiles();
      expect(store.get(old.id)).toMatchObject({
        supersededBy: entry.id, writers: { created: { kind: "agent" }, superseded: { kind: "operator" } },
      });
      expect(store.get(entry.id)).toEqual(forgotten);
    } finally {
      claimed.close();
      operator.close();
      flight.close();
    }
  });

  test("legacy Markdown stays unattributed until a known mutation", () => {
    const entry = store.put({ scope: "operator", title: "Old", body: "text" });
    const file = memoryEntryFilePath(dir, entry.scope, entry.id);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^writers: .*\n/m, ""));
    store.rebuildIndexFromFiles();
    expect(store.get(entry.id)?.writers).toBeUndefined();
    expect(store.forget(entry.id).writers).toEqual({ forgotten: { kind: "agent" } });
    expect(parseMemoryEntryMarkdown(readFileSync(file, "utf8")).entry).toEqual(store.get(entry.id)!);
  });

  test("deleting the cache and reopening reproduces search and hot block results", () => {
    seed();
    const before = snapshot();
    expect(before.all.length).toBe(6);
    expect(before.sqlite.length).toBeGreaterThan(0);
    deleteCache();
    expect(snapshot()).toEqual(before);
    // The idempotency key comes back with the entry.
    const again = store.put({ scope: "project:scout", title: "other", body: "other", idempotencyKey: "k1" });
    expect(again.title).toBe("SQLite migration");
  });

  test("rebuildIndexFromFiles reproduces the same results in place and reports counts", () => {
    seed();
    const before = snapshot();
    const result = store.rebuildIndexFromFiles();
    expect(result).toEqual({ dir, indexed: 7, skipped: [] });
    expect(snapshot()).toEqual(before);
  });

  test("an edited file wins after a rebuild, and after a reopen", () => {
    const entry = store.put({ scope: "operator", title: "Editor", body: "Uses vim." });
    const file = memoryEntryFilePath(dir, "operator", entry.id);
    writeFileSync(file, readFileSync(file, "utf8").replace("Uses vim.", "Uses helix now.").replace('title: "Editor"', "title: Preferred editor"));
    store.rebuildIndexFromFiles();
    expect(store.get(entry.id)).toMatchObject({ title: "Preferred editor", body: "Uses helix now." });
    expect(store.search("helix").map((h) => h.id)).toEqual([entry.id]);
    expect(store.search("vim")).toEqual([]);
    expect(store.buildHotBlock({ scopes: ["operator"] }).text).toContain("**Preferred editor**: Uses helix now.");

    writeFileSync(file, readFileSync(file, "utf8").replace("Uses helix now.", "Uses zed these days."));
    const later = new Date(statSync(file).mtimeMs + 5000);
    utimesSync(file, later, later);
    reopen();
    expect(store.search("zed").map((h) => h.id)).toEqual([entry.id]);
  });

  test("an open store preserves intervening Markdown edits when superseding or forgetting", () => {
    const first = store.put({ scope: "operator", title: "Editor", body: "vim" });
    const file = memoryEntryFilePath(dir, first.scope, first.id);
    writeFileSync(file, readFileSync(file, "utf8").replace("vim", "helix"));
    const { superseded, entry } = store.supersede(first.id, { title: "Editor", body: "zed" });
    expect(superseded.body).toBe("helix");
    expect(parseMemoryEntryMarkdown(readFileSync(file, "utf8")).entry.body).toBe("helix");
    const next = memoryEntryFilePath(dir, entry.scope, entry.id);
    writeFileSync(next, readFileSync(next, "utf8").replace("zed", "emacs"));
    expect(store.forget(entry.id).body).toBe("emacs");
    expect(parseMemoryEntryMarkdown(readFileSync(next, "utf8")).entry.body).toBe("emacs");
  });

  test("a same-size edit to an older entry is visible even with a newer file", () => {
    const first = store.put({ scope: "operator", title: "Editor", body: "vim" });
    const later = store.put({ scope: "operator", title: "Shell", body: "zsh" });
    const file = memoryEntryFilePath(dir, first.scope, first.id);
    const newest = memoryEntryFilePath(dir, later.scope, later.id);
    utimesSync(newest, 2_000_000_000, 2_000_000_000);
    store.rebuildIndexFromFiles();
    writeFileSync(file, readFileSync(file, "utf8").replace("vim", "zed"));
    utimesSync(file, 1_900_000_000, 1_900_000_000);
    reopen();
    expect(store.get(first.id)?.body).toBe("zed");
  });

  test("a renamed entry stays authoritative when forgotten after reopen", () => {
    const entry = store.put({ scope: "operator", title: "Editor", body: "Uses vim." });
    const file = memoryEntryFilePath(dir, entry.scope, entry.id);
    const moved = join(dir, "entries", "renamed.md");
    renameSync(file, moved);
    reopen();
    store.forget(entry.id);
    expect(existsSync(file)).toBe(false);
    expect(parseMemoryEntryMarkdown(readFileSync(moved, "utf8")).entry.forgottenAt).toBe(clock);
    deleteCache();
    expect(store.list()).toEqual([]);
  });

  test("entry discovery skips linked directories and writes refuse a linked scope", () => {
    const linked = join(dir, "archive");
    mkdirSync(linked);
    mkdirSync(join(dir, "entries"));
    writeFileSync(join(linked, "archived.md"), "---\nid: archived\nscope: operator\ntitle: Archived\n---\nBody");
    symlinkSync(linked, join(dir, "entries", "operator"), "junction");
    expect(store.rebuildIndexFromFiles().indexed).toBe(0);
    expect(() => store.put({ scope: "operator", title: "New", body: "New" })).toThrow();
    expect(readdirSync(linked)).toEqual(["archived.md"]);
  });

  test("entry writes and walks reject a memory directory replaced by a link", () => {
    const root = join(dir, "root");
    const outside = join(dir, "outside-file-tree");
    mkdirSync(join(outside, "entries"), { recursive: true });
    writeFileSync(join(outside, "entries", "outside.md"), "---\nid: outside\nscope: operator\ntitle: Outside\n---\nBody");
    const opened = new MemoryStore({ path: ":memory:", memoryDir: root });
    try {
      symlinkSync(outside, root, "junction");
      expect(() => opened.put({ scope: "operator", title: "New", body: "New" })).toThrow(MemoryValidationError);
      expect(() => opened.rebuildIndexFromFiles()).toThrow(MemoryValidationError);
      expect(readdirSync(join(outside, "entries"))).toEqual(["outside.md"]);
    } finally {
      opened.close();
    }
  });

  test("JSON-like identity tokens survive a file rebuild", () => {
    const entry = store.put({ scope: "operator", title: "Editor", body: "Uses vim.", workspaceId: "null", ownerId: "1e3" });
    deleteCache();
    expect(store.get(entry.id)).toEqual(entry);
  });

  test("a multiline supersession reference cannot add front-matter fields on rewrite", () => {
    const original = store.put({ scope: "operator", title: "Editor", body: "Uses vim." });
    const blank = renderMemoryEntryMarkdown(original).replace("supersededBy: null", "supersededBy: ");
    expect(parseMemoryEntryMarkdown(blank).entry.supersededBy).toBeNull();
    expect(() => parseMemoryEntryMarkdown(blank.replace("supersededBy: ", 'supersededBy: ""'))).toThrow(MemoryValidationError);
    const literal = renderMemoryEntryMarkdown({ ...original, supersededBy: "null" });
    expect(parseMemoryEntryMarkdown(literal).entry.supersededBy).toBe("null");
    const text = renderMemoryEntryMarkdown(original).replace("supersededBy: null", 'supersededBy: "next\\npinned: true"');
    expect(() => parseMemoryEntryMarkdown(text)).toThrow(MemoryValidationError);
    expect(() => renderMemoryEntryMarkdown({ ...original, supersededBy: "next\npinned: true" })).toThrow(MemoryValidationError);
  });

  test("front matter rejects duplicate core fields and unsafe extensions without changing the body", () => {
    const entry = store.put({ scope: "operator", title: "Title", body: "pinned: true\n---\nid: other" });
    const extra = { imported_from: "other: ledger" };
    const text = renderMemoryEntryMarkdown(entry, { extra });
    expect(parseMemoryEntryMarkdown(text)).toMatchObject({ entry, extra });
    for (const [key, value] of [
      ["id", "other"], ["scope", "repo:a"], ["pinned", "true"], ["bad key", "x"], ["__proto__", "x"],
      ["source", "x\0"], ["source", "bad\rvalue"], ["source", "a\u2028b"], ["source", "x\npinned: true"],
    ] as const) {
      expect(() => renderMemoryEntryMarkdown(entry, { extra: { [key]: value } })).toThrow(MemoryValidationError);
      const changed = text.replace("imported_from: other: ledger", `${key}: ${value}`);
      expect(() => parseMemoryEntryMarkdown(changed)).toThrow(MemoryValidationError);
    }
  });

  test("front matter bounds extra fields by count and UTF-8 bytes on read and write", () => {
    const entry = store.put({ scope: "operator", title: "Title", body: "Body" });
    const extra = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`key${i}`, "é".repeat(512)]));
    const text = renderMemoryEntryMarkdown(entry, { extra });
    const parsed = parseMemoryEntryMarkdown(text);
    expect(Object.getPrototypeOf(parsed.extra)).toBeNull();
    expect(parsed.extra).toEqual(extra);
    expect(() => renderMemoryEntryMarkdown(entry, { extra: { ...extra, more: "x" } })).toThrow(MemoryValidationError);
    expect(() => parseMemoryEntryMarkdown(text.replace("key0:", "more: x\nkey0:"))).toThrow(MemoryValidationError);
    expect(() => renderMemoryEntryMarkdown(entry, { extra: { key: "é".repeat(513) } })).toThrow(MemoryValidationError);
    expect(() => parseMemoryEntryMarkdown(text.replace("key0: ", "key0: x"))).toThrow(MemoryValidationError);
    expect(() => renderMemoryEntryMarkdown({ ...entry, createdAt: -1 })).toThrow(MemoryValidationError);
  });

  test("a hand-written file is indexed and a deleted file is dropped", () => {
    const kept = store.put({ scope: "operator", title: "Kept", body: "stays" });
    const removed = store.put({ scope: "operator", title: "Removed", body: "goes away" });
    rmSync(memoryEntryFilePath(dir, "operator", removed.id));
    mkdirSync(join(dir, "entries", "rooms", "launch"), { recursive: true });
    writeFileSync(
      join(dir, "entries", "rooms", "launch", "note.md"),
      "---\nid: mem_handwritten1\nscope: room:launch\ntitle: Launch window\ntags: launch, dates\npinned: true\nwrittenAt: 2024-01-02T03:04:05.000Z\n---\n\nShip on Tuesday.\n",
    );
    writeFileSync(join(dir, "entries", "broken.md"), "no front matter here\n");
    const result = store.rebuildIndexFromFiles();
    expect(result.indexed).toBe(2);
    expect(result.skipped).toEqual([{ file: join("entries", "broken.md"), reason: expect.stringContaining("front-matter") }]);
    expect(existsSync(join(dir, "entries", "broken.md"))).toBe(true);
    expect(store.get(removed.id)).toBeNull();
    expect(store.get(kept.id)).not.toBeNull();
    expect(store.get("mem_handwritten1")).toMatchObject({
      scope: "room:launch", title: "Launch window", body: "Ship on Tuesday.", tags: ["launch", "dates"],
      pinned: true, trust: "explicit", createdAt: Date.parse("2024-01-02T03:04:05.000Z"),
    });
    expect(store.search("tuesday").map((h) => h.id)).toEqual(["mem_handwritten1"]);
    // A later API write keeps the hand-written file where the operator put it.
    store.forget("mem_handwritten1");
    expect(readFileSync(join(dir, "entries", "rooms", "launch", "note.md"), "utf8")).toContain("forgottenAt: 2023-");
    expect(existsSync(join(dir, "entries", "rooms", "launch", "mem_handwritten1.md"))).toBe(false);
  });

  test("a store with no files still works", () => {
    const mem = new MemoryStore({ path: ":memory:", now: () => clock });
    try {
      const entry = mem.put({ scope: "operator", title: "t", body: "b" });
      expect(mem.dir).toBeNull();
      expect(mem.get(entry.id)).toEqual(entry);
      expect(mem.rebuildIndexFromFiles()).toEqual({ dir: null, indexed: 0, skipped: [] });
      expect(mem.get(entry.id)).toEqual(entry);
    } finally {
      mem.close();
    }
  });
});

describe("cache reads", () => {
  const dbOf = (owner: MemoryStore): Database => (owner as unknown as { db: Database }).db;

  test("lists, scope pages and radar read an index in order", () => {
    const cache = new MemoryStore({ path: ":memory:", now: () => clock });
    try {
      // One page is 500 rows. The oldest entry, on the second page, is the match.
      dbOf(cache).transaction(() => {
        cache.put({ scope: "project:scout", title: "Oldest", body: "text", facets: ["platform.ios"] });
        tick();
        for (let index = 0; index < 500; index += 1) {
          cache.put({ scope: "project:scout", title: `Note ${index}`, body: "text", pinned: index % 100 === 0 });
        }
      })();
      const reads = (work: () => unknown) => [...counted(dbOf(cache), work).tally.sql];
      const seen = [
        ...reads(() => cache.list({ scope: "project:scout" })),
        ...reads(() => cache.listAllActive()),
        ...reads(() => [...cache.activeRadarEntries("project:scout", -1, clock)]),
        ...reads(() => {
          const matches = cache.queryByScope({ workspaceId: "default", scopeExpr: "platform.ios" });
          expect(matches.map((entry) => entry.title)).toEqual(["Oldest"]);
        }),
      ];
      expect(seen).toHaveLength(5);
      for (const [sql, { params }] of seen) assertPlan(dbOf(cache), sql, { params });
    } finally {
      cache.close();
    }
  });

  test("an older Scout's cache gets the page indexes, and forget clears a search row it wrote", () => {
    const kept = store.put({ scope: "operator", title: "Keep", body: "orchard" });
    const gone = store.put({ scope: "operator", title: "Drop", body: "orchard" });
    const db = dbOf(store);
    const indexes = () => (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    const current = indexes();
    db.exec(`DROP INDEX memory_entries_radar_idx; DROP INDEX memory_entries_workspace_order_idx;
      CREATE INDEX memory_entries_workspace_idx ON memory_entries (workspace_id, pinned DESC, updated_at DESC);
      DELETE FROM memory_entries_fts WHERE entry_id = '${gone.id}';
      INSERT INTO memory_entries_fts (entry_id, title, body, tags, scope) VALUES ('${gone.id}', 'Drop', 'orchard', '', 'operator');`);

    new MemoryStore({ path: store.path, now: () => clock }).close();
    expect(indexes()).toEqual(current);

    store.forget(gone.id);
    expect(store.search("orchard").map((hit) => hit.id)).toEqual([kept.id]);
    store.forget(kept.id);
    expect(db.query("SELECT COUNT(*) AS n FROM memory_entries_fts").get()).toEqual({ n: 0 });
  });

  test("a rebuild never deletes search rows one entry at a time", () => {
    for (const title of ["One", "Two", "Three"]) store.put({ scope: "operator", title, body: "orchard" });
    const { result, tally } = counted(dbOf(store), () => store.rebuildIndexFromFiles());
    expect(result.indexed).toBe(3);
    expect([...tally.sql.keys()].filter((sql) => /DELETE FROM memory_entries_fts WHERE/.test(sql))).toEqual([]);
    expect(store.search("orchard")).toHaveLength(3);
  });
});

const LEGACY_SCHEMA = `
CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT 'default', owner_id TEXT NOT NULL DEFAULT 'operator',
  idempotency_key TEXT, scope TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]', facets TEXT NOT NULL DEFAULT '[]', pinned INTEGER NOT NULL DEFAULT 0,
  trust TEXT NOT NULL DEFAULT 'explicit', source_ref TEXT, verified_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, ttl_at INTEGER, superseded_by TEXT, forgotten_at INTEGER
);
CREATE VIRTUAL TABLE memory_entries_fts USING fts5(entry_id UNINDEXED, title, body, tags, scope, tokenize = 'porter unicode61');
PRAGMA user_version = 3;
`;

type LegacyRow = [string, string | null, string, string, string, string, number, string, string | null, number, number | null, string | null, number | null];

const LEGACY_ROWS: LegacyRow[] = [
  ["mem_legacy1", null, "operator", "Prefers bun", "Use bun, not npm.", '["tooling"]', 1, "explicit", null, 1_700_000_000_000, null, null, null],
  ["mem_legacy2", "idem-2", "project:scout", "Port", "Broker on 43110", "[]", 0, "receipt", "commit abc123", 1_700_000_001_000, null, "mem_legacy3", null],
  ["mem_legacy3", null, "project:scout", "Port", "Broker on 24400 in dev", "[]", 0, "receipt", null, 1_700_000_002_000, null, null, null],
  ["mem_legacy4", null, "role:reviewer", "Old rule", "forget me", "[]", 0, "inferred", null, 1_700_000_003_000, 1_700_000_900_000, null, 1_700_000_004_000],
];

function writeLegacyDb(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(LEGACY_SCHEMA);
  for (const [id, key, scope, title, body, tags, pinned, trust, source, at, ttl, superseded, forgotten] of LEGACY_ROWS) {
    db.query(`INSERT INTO memory_entries
      (id, idempotency_key, scope, title, body, tags, pinned, trust, source_ref, verified_at, created_at, updated_at, ttl_at, superseded_by, forgotten_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, key, scope, title, body, tags, pinned, trust, source, at, at, forgotten ?? at, ttl, superseded, forgotten);
  }
  db.close();
}

function legacyEntries(path: string) {
  // Read through a copy so the legacy database itself is never opened for writing.
  const copy = join(dir, "legacy-copy.sqlite");
  copyFileSync(path, copy);
  const legacy = new MemoryStore({ path: copy, memoryDir: null });
  try {
    return LEGACY_ROWS.map(([id]) => legacy.get(id)!);
  } finally {
    legacy.close();
  }
}

describe("legacy sqlite migration", () => {
  let home: string;
  let memoryDir: string;
  let legacyPath: string;

  beforeEach(() => {
    home = join(dir, "home");
    memoryDir = join(home, "memory");
    legacyPath = join(memoryDir, "memory.sqlite");
    writeLegacyDb(legacyPath);
  });

  test("a legacy expiry beyond the ISO date range does not interrupt migration", () => {
    const db = new Database(legacyPath);
    db.query("UPDATE memory_entries SET ttl_at = ? WHERE id = 'mem_legacy1'").run(Number.MAX_SAFE_INTEGER);
    db.close();
    const migrated = new MemoryStore({ env: { OPENSCOUT_HOME: home }, now: () => clock });
    try {
      expect(migrated.get("mem_legacy3")?.title).toBe("Port");
      expect(migrated.get("mem_legacy1")?.ttlAt).toBe(Number.MAX_SAFE_INTEGER);
      expect(migrated.renderScopeMarkdown("operator")).toContain(String(Number.MAX_SAFE_INTEGER));
    } finally {
      migrated.close();
    }
  });

  test("dry run previews every row and writes nothing", () => {
    const bytes = readFileSync(legacyPath);
    const result = migrateLegacyMemorySqlite({ memoryDir });
    expect(result).toMatchObject({ dryRun: true, found: true, total: 4, written: 4, skipped: 0, markerPath: null });
    expect(result.items.map((i) => [i.id, i.action, i.file])).toEqual([
      ["mem_legacy1", "write", join("entries", "operator", "mem_legacy1.md")],
      ["mem_legacy2", "write", join("entries", "projects", "scout", "mem_legacy2.md")],
      ["mem_legacy3", "write", join("entries", "projects", "scout", "mem_legacy3.md")],
      ["mem_legacy4", "write", join("entries", "roles", "reviewer", "mem_legacy4.md")],
    ]);
    expect(readdirSync(memoryDir)).toEqual(["memory.sqlite"]);
    expect(readFileSync(legacyPath).equals(bytes)).toBe(true);
  });

  test("apply exports every row, keeps the legacy database and is safe to repeat", () => {
    const bytes = readFileSync(legacyPath);
    const result = migrateLegacyMemorySqlite({ memoryDir, dryRun: false, now: () => clock });
    expect(result).toMatchObject({ dryRun: false, total: 4, written: 4, skipped: 0, markerPath: join(memoryDir, "legacy-migration.json") });
    expect(readFileSync(legacyPath).equals(bytes)).toBe(true);
    expect(JSON.parse(readFileSync(result.markerPath!, "utf8"))).toMatchObject({ source: "memory.sqlite", total: 4, written: 4, skipped: 0 });
    const exported = readFileSync(join(memoryDir, "entries", "projects", "scout", "mem_legacy2.md"), "utf8");
    expect(exported).toContain("migratedFrom: legacy-sqlite");
    expect(exported).toContain('sourceRef: "commit abc123"');
    expect(exported).toContain('idempotencyKey: "idem-2"');

    const again = migrateLegacyMemorySqlite({ memoryDir, dryRun: false, now: () => clock });
    expect(again).toMatchObject({ total: 4, written: 0, skipped: 4 });
    expect(again.items.every((i) => i.reason === "file already exists")).toBe(true);

    const migrated = new MemoryStore({ env: { OPENSCOUT_HOME: home }, now: () => clock });
    try {
      expect(LEGACY_ROWS.map(([id]) => migrated.get(id)!)).toEqual(legacyEntries(legacyPath));
      expect(migrated.list().map((e) => e.id)).toEqual(["mem_legacy1", "mem_legacy3"]);
      expect(migrated.search("43110", { includeSuperseded: true }).map((h) => h.id)).toEqual(["mem_legacy2"]);
      expect(migrated.search("forget", { includeSuperseded: true, includeExpired: true })).toEqual([]);
      // Provenance survives a later rewrite of the file.
      migrated.forget("mem_legacy1");
      expect(readFileSync(join(memoryDir, "entries", "operator", "mem_legacy1.md"), "utf8")).toContain("migratedFrom: legacy-sqlite");
    } finally {
      migrated.close();
    }
  });

  test("the first open from the home exports a legacy ledger once and leaves it in place", () => {
    const bytes = readFileSync(legacyPath);
    const expected = legacyEntries(legacyPath);
    const opened = new MemoryStore({ env: { OPENSCOUT_HOME: home }, now: () => clock });
    try {
      expect(LEGACY_ROWS.map(([id]) => opened.get(id)!)).toEqual(expected);
      expect(existsSync(join(memoryDir, "legacy-migration.json"))).toBe(true);
      expect(readFileSync(legacyPath).equals(bytes)).toBe(true);
    } finally {
      opened.close();
    }
    const manual = new MemoryStore({ env: { OPENSCOUT_HOME: join(dir, "home2") }, autoMigrateLegacy: false });
    manual.close();
  });

  test("migration refuses a linked memory root or marker even with no rows to export", () => {
    const linked = join(home, "linked");
    symlinkSync(memoryDir, linked, "junction");
    const options = { dryRun: false, updatedSince: Number.MAX_SAFE_INTEGER };
    expect(() => migrateLegacyMemorySqlite({ ...options, memoryDir: linked })).toThrow(MemoryValidationError);
    const marker = join(memoryDir, "legacy-migration.json");
    expect(existsSync(marker)).toBe(false);
    symlinkSync(legacyPath, marker);
    expect(() => migrateLegacyMemorySqlite({ ...options, memoryDir })).toThrow(MemoryValidationError);
    expect(readFileSync(marker)).toEqual(readFileSync(legacyPath));
  });

  test("manual and automatic migration ignore a symlinked ledger", () => {
    const outside = join(home, "outside.sqlite");
    renameSync(legacyPath, outside);
    symlinkSync(outside, legacyPath);
    expect(migrateLegacyMemorySqlite({ memoryDir, dryRun: false }).found).toBe(false);
    const opened = new MemoryStore({ env: { OPENSCOUT_HOME: home } });
    try {
      expect(opened.list()).toEqual([]);
      expect(readdirSync(memoryDir)).toEqual(["memory.sqlite"]);
    } finally {
      opened.close();
    }
  });

  test("in-place promotion preserves an existing hand edit even without a legacy file column", () => {
    const target = memoryEntryFilePath(memoryDir, "operator", "mem_legacy1");
    mkdirSync(join(memoryDir, "entries", "operator"), { recursive: true });
    const edited = "---\nid: mem_legacy1\nscope: operator\ntitle: Edited\n---\nHand-written body";
    writeFileSync(target, edited);
    const opened = new MemoryStore({ path: legacyPath });
    try {
      expect(readFileSync(target, "utf8")).toBe(edited);
      expect(opened.get("mem_legacy1")?.body).toBe("Hand-written body");
    } finally {
      opened.close();
    }
  });

  test("failed in-place promotion keeps the only copy of invalid rows and retries after repair", () => {
    const db = new Database(legacyPath);
    db.exec("UPDATE memory_entries SET title = '' WHERE id = 'mem_legacy1'");
    db.close();
    expect(() => new MemoryStore({ path: legacyPath })).toThrow(/promotion failed/);
    expect(existsSync(memoryEntryFilePath(memoryDir, "operator", "mem_legacy1"))).toBe(false);
    const source = new Database(legacyPath);
    try {
      expect(source.query("SELECT value FROM memory_cache_meta WHERE key = 'truth'").get()).toBeNull();
      expect(source.query("SELECT body FROM memory_entries WHERE id = 'mem_legacy1'").get()).toEqual({ body: "Use bun, not npm." });
      source.exec("UPDATE memory_entries SET title = 'Repaired' WHERE id = 'mem_legacy1'");
    } finally {
      source.close();
    }
    const retried = new MemoryStore({ path: legacyPath });
    try {
      expect(retried.get("mem_legacy1")?.title).toBe("Repaired");
      expect(retried.rebuildIndexFromFiles().indexed).toBe(LEGACY_ROWS.length);
    } finally {
      retried.close();
    }
  });

  test("a legacy database opened in place gets a file for every row", () => {
    const expected = legacyEntries(legacyPath);
    const inPlace = new MemoryStore({ path: legacyPath, now: () => clock });
    try {
      expect(LEGACY_ROWS.map(([id]) => inPlace.get(id)!)).toEqual(expected);
      expect(existsSync(join(memoryDir, "entries", "roles", "reviewer", "mem_legacy4.md"))).toBe(true);
      expect(inPlace.rebuildIndexFromFiles().indexed).toBe(4);
      expect(LEGACY_ROWS.map(([id]) => inPlace.get(id)!)).toEqual(expected);
    } finally {
      inPlace.close();
    }
  });

  test("reports a missing legacy database without failing", () => {
    expect(migrateLegacyMemorySqlite({ memoryDir: join(dir, "nowhere"), dryRun: false })).toMatchObject({ found: false, total: 0, markerPath: null });
    expect(existsSync(join(dir, "nowhere"))).toBe(false);
  });
});

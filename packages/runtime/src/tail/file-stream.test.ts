import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rename, link, symlink, rm, mkdir, unlink, open } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionFiles } from "./file-stream.js";
import type { TailEvent } from "./types.js";

test("a session only admits structured project touches and projects public tool fields", () => {
  const s = new SessionFiles("/proj", "claude", "x");
  const event = { kind: "tool", source: "claude", sessionId: "x", id: "1", ts: 1, cwd: "/proj", summary: "Edit",
    raw: { message: { content: [{ type: "tool_use", id: "tool1", name: "Edit",
      input: { file_path: "src/view.ts", old_string: "before", new_string: "after" } }] } } } as TailEvent;
  expect(s.project({ ...event, sessionId: "other" })).toBeUndefined();
  expect(s.project({ ...event, source: "codex" })).toBeUndefined();
  for (const path of ["../x.ts", "/proj2/neighbor.ts", ".env.json", "credentials.json", "secrets/key.ts", "img.png"]) {
    s.project({ ...event, raw: { tool: "Read", path } });
  }
  expect(s.files.size).toBe(0);
  expect(s.project(event)).toMatchObject({ path: "src/view.ts", call: "tool1", preview: "-before\n+after" });
  expect(s.project({ ...event, raw: { tool: "Read", path: '"/proj/src/view.ts"' } })).toMatchObject({path: "src/view.ts"});
  expect(s.files.get("src/view.ts")?.state).toBe("modified");
  expect(s.project({ ...event, kind: "assistant", raw: { payload: { type: "reasoning" } } })).toBeUndefined();
});

test("file events carry the turn model and reported line counts independently of preview length", () => {
  const s = new SessionFiles("/proj", "antigravity", "x");
  const event = { kind: "tool", source: "antigravity", sessionId: "x", id: "e", ts: 1, cwd: "/proj",
    summary: "Edit", model: "turn-model" } as TailEvent;
  const edit = (add: unknown, tool = "Edit") => s.project({ ...event, raw: { tool, path: "a.ts",
    diff: { add, del: 0, preview: "+line", private: "hidden" } } });
  expect(edit(140)).toMatchObject({ path: "a.ts", model: "turn-model", preview: "+line", delta: { add: 140, del: 0 } });
  expect(JSON.stringify(edit(140))).not.toContain("hidden");
  for (const bad of [edit(-1), edit(0.5), edit("3"), edit(7, "Read")]) {
    expect(JSON.stringify(bad)).not.toContain('"delta"');
  }
});

test("snapshots follow replacements and recreation, stop on cancellation and refuse non-source reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "file-stream-"));
  const abort = new AbortController();
  const files = new SessionFiles(root, "codex", "id");
  const watch = (path: string) => files.watch(path, abort.signal);
  const observe = (path: string) => files.observe({path, state: "modified", lastTouchedAt: 1});
  const file = join(root, "a.ts");
  try {
    await writeFile(file, "one");
    await expect(watch("a.ts").next()).rejects.toThrow("not observed");
    observe("a.ts");
    const stream = watch("a.ts");
    expect((await stream.next()).value).toMatchObject({text: "one"});
    await writeFile(file + ".tmp", "two");
    await rename(file + ".tmp", file);
    expect((await stream.next()).value).toMatchObject({text: "two"});
    await unlink(file);
    expect((await stream.next()).value).toMatchObject({type: "missing"});
    await writeFile(file, "again");
    expect((await stream.next()).value).toMatchObject({text: "again"});
    await mkdir(join(root, "real"));
    await writeFile(join(root, "real", "test.ts"), "test");
    await symlink(join(root, "real"), join(root, "alias"));
    observe("alias/test.ts");
    await expect(watch("alias/test.ts").next()).rejects.toThrow();
    await link(file, join(root, "hard.ts"));
    await expect(watch("a.ts").next()).rejects.toThrow();
    await unlink(join(root, "hard.ts"));
    const alias = new SessionFiles(join(root, "alias"), "codex", "id");
    alias.observe({path: "test.ts", state: "read", lastTouchedAt: 1});
    await expect(alias.watch("test.ts", abort.signal).next()).rejects.toThrow();
    for (const bad of ["\0", "x".repeat(160001), Buffer.from([255])]) {
      await writeFile(file, bad);
      await expect(watch("a.ts").next()).rejects.toThrow();
    }
    abort.abort();
    expect((await stream.next()).done).toBe(true);
  } finally { abort.abort(); await rm(root, { recursive: true, force: true }); }
});

test("only visible assistant text accompanies an edit", () => {
  const files = new SessionFiles("/project", "claude", "id");
  const e = { id: "msg", source: "claude", sessionId: "id", kind: "assistant", ts: 1, summary: "discard",
    raw: { message: { content: [{ type: "thinking", thinking: "internal" }, { type: "text", text: "Running tests" }] } } } as TailEvent;
  expect(files.project(e)?.summary).toBe("Running tests");
  expect(files.project({ ...e, raw: { message: { content: [{ type: "thinking" }] } } })).toBeUndefined();
});

test("Codex file changes fan out by observed path, including result-only edits", () => {
  const files = new SessionFiles("/project", "codex", "id");
  const e = { id: "result", sessionId: "id", source: "codex", kind: "tool-result", cwd: "/project", ts: 1,
    raw: { payload: { type: "item_completed", item: { type: "FileChange", changes: [
      { path: "src/a.ts", diff: "+first" }, { path: "../escape.ts" }, { path: "src/b.ts", diff: "+second" },
    ] } } } } as TailEvent;
  expect(files.projectBatch(e)).toMatchObject([
    { id: "result:file:0", path: "src/a.ts", preview: "+first" },
    { id: "result:file:2", path: "src/b.ts", preview: "+second" },
  ]);
  const patch = "*** Begin Patch\n*** Update File: a.ts\n+alpha\n*** Add File: b.ts\n+beta\n*** End Patch";
  expect(files.projectBatch({ ...e, kind: "tool", raw: { payload: { name: "apply_patch", input: patch } } }))
    .toMatchObject([{ path: "a.ts", preview: "+alpha" }, { path: "b.ts", preview: "+beta" }]);
  expect(files.files.size).toBe(4);
  expect(files.projectBatch({ ...e, sessionId: "wrong" })).toHaveLength(0);
});

test("shared watches follow created and replaced parent directories without discovering other files", async () => {
  const root = await mkdtemp(join(tmpdir(), "follow-source-"));
  const left = new AbortController(), right = new AbortController();
  const files = new SessionFiles(root, "codex", "id");
  const name = "src/own.ts";
  const file = join(root, name);
  files.observe({ path: name, lastTouchedAt: 1, state: "modified" });
  const a = files.watch(name, left.signal), b = files.watch(name, right.signal);
  try {
    expect((await a.next()).value).toMatchObject({ type: "missing" });
    expect((await b.next()).value).toMatchObject({ type: "missing" });
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "sibling.ts"), "unrelated");
    await writeFile(file, "one");
    expect((await a.next()).value).toMatchObject({ text: "one" });
    expect((await b.next()).value).toMatchObject({ text: "one" });
    const waiting = a.next();
    left.abort();
    expect((await waiting).done).toBe(true);
    await rename(join(root, "src"), join(root, "old"));
    await mkdir(join(root, "src"));
    await writeFile(file, "two");
    expect((await b.next()).value).toMatchObject({ text: "two" });
    expect([...files.files.keys()]).toEqual([name]);
    await writeFile(file, "three");
    expect((await b.next()).value).toMatchObject({ text: "three" });
    // Directory events alone can wait until close on macOS.
    const writer = await open(file, "a");
    try {
      await writer.write(" more");
      expect((await b.next()).value).toMatchObject({ text: "three more" });
    } finally { await writer.close(); }
  } finally {
    left.abort();
    right.abort();
    await rm(root, { recursive: true, force: true });
  }
});

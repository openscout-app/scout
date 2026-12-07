import { test } from "node:test";
import assert from "node:assert/strict";
import { createBlockRegistry, registerBlockRenderer, renderBlock, summarizeBlock, renderTask, blocks } from "../lib/blocks.mjs";
import { normalizeSpec, normalizeMessage, stripBlockFences, filterThreads, toThread, normalizeLens, fitPayload, threadsFromMessages } from "../lib/view-model.mjs";
import { resolveMode } from "../lib/adapter.mjs";

test("built-in block renderers: git-commit@1, vercel-deployment@1, sandbox@1, generic", () => {
  const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const gc = renderBlock({ schema: "git-commit", version: 1, data: { sha, title: "fix <script>" } });
  assert.match(gc, /a1b2c3d/);
  assert.match(gc, /fix &lt;script&gt;/, "escapes");
  const dep = renderBlock({ schema: "vercel-deployment", version: 1, data: { url: "https://x.vercel.app", gitSha: sha } });
  assert.match(dep, /data-vb-link="https:\/\/x.vercel.app"/);
  assert.match(renderBlock({ schema: "sandbox", version: 1, data: { id: "sbx-1", action: "failed" } }), /data-tone="bad"/);
  assert.match(renderBlock({ schema: "mystery", version: 3, data: { a: 1, b: "two" } }), /mystery@3/);
  assert.equal(summarizeBlock({ schema: "git-commit", version: 1, data: { sha, title: "t" } }), "commit a1b2c3d t");
});

test("unsafe links are not linked", () => {
  const html = renderBlock({ schema: "vercel-deployment", version: 1, data: { url: "javascript:alert(1)" } });
  assert.doesNotMatch(html, /href=/);
});

test("registerBlockRenderer: exact version beats name; unregister; throwing renderer falls back", () => {
  const off1 = registerBlockRenderer("deploy-plan", () => "<b>any</b>");
  const off2 = registerBlockRenderer("deploy-plan@2", (b, ui) => ui.card({ block: b, title: "v2" }));
  assert.match(renderBlock({ schema: "deploy-plan", version: 2, data: {} }), /v2/);
  assert.equal(renderBlock({ schema: "deploy-plan", version: 1, data: {} }), "<b>any</b>");
  off2();
  off1();
  assert.ok(!blocks.has("deploy-plan"));
  const reg = createBlockRegistry({ boom: () => { throw new Error("x"); } });
  const orig = console.warn; console.warn = () => {};
  assert.match(reg.render({ schema: "boom", version: 1, data: { k: "v" } }), /vb-kv/);
  console.warn = orig;
  assert.throws(() => registerBlockRenderer("Bad Key", () => ""), TypeError);
});

test("per-instance registries via extend() don't leak", () => {
  const child = blocks.extend({ "only-here@1": () => "<i>child</i>" });
  assert.equal(child.render({ schema: "only-here", version: 1, data: {} }), "<i>child</i>");
  assert.doesNotMatch(blocks.render({ schema: "only-here", version: 1, data: {} }), /child/);
});

test("scout-task@1 example extension plugs in", async () => {
  const { scoutRenderers } = await import("../extensions/scout-blocks.mjs");
  const reg = blocks.extend(scoutRenderers);
  const html = reg.render({ schema: "scout-task", version: 1, data: { taskId: "TSK-1", title: "Ship", status: "in_progress", priority: "high" } });
  assert.match(html, /TSK-1[\s\S]*·[\s\S]*High/);
  assert.match(html, /In progress/);
  assert.ok(!blocks.has("scout-task@1"), "core registry untouched");
});

test("native task is one quiet line: dot · state · holder · lease · needs", () => {
  const claimed = renderTask({ state: "claimed", owner: "board:client:ada", claim: { actor: "board:client:claude", until: new Date(Date.now() + 600000).toISOString() }, needs: ["8"] });
  assert.match(claimed, /vb-taskline[\s\S]*Claimed[\s\S]*claude[\s\S]*left[\s\S]*needs #8/);
  assert.match(renderTask({ state: "blocked", owner: "x", blocked: { kind: "input", reason: "need copy" } }), /data-tone="bad"[\s\S]*input: need copy/);
  assert.match(renderTask({ state: "completed", owner: "x", result: "done!" }), /Completed[\s\S]*done!/);
  assert.equal(renderTask(null), "");
});

test("restraint guard: no gradients, keyframes, animations, or button clutter inside blocks", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/viewer.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /gradient\(|@keyframes|animation:/);
  assert.doesNotMatch(css, /border-radius:\s*999|glow|text-shadow/, "no pill radii or glow anywhere");
  const { scoutRenderers } = await import("../extensions/scout-blocks.mjs");
  const html = [renderTask({ state: "claimed", owner: "a" }), scoutRenderers["scout-task@1"].render({ schema: "scout-task", version: 1, data: { taskId: "T", title: "x", status: "delivered", priority: "high" } }, (await import("../lib/blocks.mjs")).ui)].join("");
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /vb-rail/);
});

test("viewSpec@1 normalization: unknown types fall back to feed, never throws", () => {
  const { spec, notes } = normalizeSpec({ title: "T", layout: "split", blocks: [{ type: "status-strip" }, { type: "kanban" }, { type: "thread-focus" }, { type: "task-list", filter: "open", limit: 999 }, null] });
  assert.equal(spec.layout, "split");
  assert.deepEqual(spec.blocks.map((b) => b.type), ["status-strip", "feed", "feed", "task-list", "feed"]);
  assert.equal(spec.blocks[1].fallbackFrom, "kanban");
  assert.equal(spec.blocks[3].limit, 50);
  assert.deepEqual(spec.blocks[3].filter, { state: "open" });
  assert.ok(notes.length >= 3);
  assert.equal(normalizeSpec("{nope").spec, null);
  assert.equal(normalizeSpec([1]).spec, null);
  assert.equal(normalizeSpec({ layout: "grid" }).spec.layout, "stack");
  assert.equal(normalizeSpec(JSON.stringify({ blocks: [{ type: "feed" }] })).spec.blocks.length, 1);
  assert.equal(normalizeSpec({ blocks: Array(12).fill({ type: "feed" }) }).spec.blocks.length, 8);
  assert.equal(normalizeLens("crew"), "feed");
});

test("messages: fences stripped, reactions counted, board.* labels hidden", () => {
  const m = normalizeMessage({ id: 5, text: "hi\n\n```json#git-commit@1\n{\"sha\":\"x\"}\n```\nbye", reactions: { eyes: ["a", "b"] }, labels: { "board.task": "ready", step: "fix" }, by: { actor: "board:client:ada" } });
  assert.equal(m.text, "hi\n\nbye");
  assert.deepEqual(m.reactions, [{ emoji: "eyes", count: 2, actors: ["a", "b"] }]);
  assert.deepEqual(m.labels, { step: "fix" });
  assert.equal(m.author.name, "ada");
  assert.equal(stripBlockFences("```json#a@1\n{}\n```"), "");
});

test("threads, filters, payload fit", () => {
  const ts = threadsFromMessages([
    { id: "1", re: null, text: "root", createdAt: "2026-01-01T00:00:00Z", labels: { step: "fix" }, task: { state: "claimed" } },
    { id: "2", re: "1", text: "reply", createdAt: "2026-01-01T00:01:00Z" },
    { id: "3", re: null, text: "other", createdAt: "2026-01-01T00:02:00Z" },
  ]);
  assert.equal(ts.length, 2);
  assert.equal(ts[0].replies.length, 1);
  assert.equal(filterThreads(ts, { state: "open" }).length, 1);
  assert.equal(filterThreads(ts, { label: { step: "fix" } }).length, 1);
  assert.equal(filterThreads(ts, { text: "REPLY" }).length, 1);
  const big = { threads: Array.from({ length: 50 }, (_, i) => toThread({ id: String(i), text: "x".repeat(5000) })) };
  fitPayload(big, 60_000);
  assert.ok(big.truncated && big.threads.length < 50 && big.threads.length >= 1);
});

test("adapter mode resolution", () => {
  assert.equal(resolveMode({}), "serve");
  assert.equal(resolveMode({ BOARD_URL: "https://b.example/api/board" }), "url");
  assert.equal(resolveMode({ VERCEL_TOKEN: "t", VERCEL_TEAM: "acme" }), "team");
  assert.equal(resolveMode({ VERCEL_TEAM: "acme" }), "team");
  assert.equal(resolveMode({ VB_MEMORY: "1", BOARD_URL: "x" }), "memory");
  assert.equal(resolveMode({ VB_MODE: "vercel" }), "vercel");
});

test("core has zero imports from svb/, scout/, scout-core/", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = ["server.mjs", "build.mjs", ...(await readdir(new URL("../lib/", import.meta.url))).map((f) => `lib/${f}`), ...(await readdir(new URL("../src/", import.meta.url))).filter((f) => f.endsWith(".js")).map((f) => `src/${f}`)];
  for (const f of files) {
    const src = await readFile(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from\s+["'](?:[^"']*\/)?(svb|scout-core|scout)\//, f);
    assert.doesNotMatch(src, /scout-task@1/, f);
  }
});

test("restraint guard: task actions are quiet text on a hairline (no fills, pills, or glow)", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/viewer.css", import.meta.url), "utf8");
  const rules = [...css.matchAll(/([^{}]*\.vb-(?:taskbar|taskact|lease|taskform|newtask|taskkinds)[^{}]*)\{([^}]*)\}/g)];
  assert.ok(rules.length >= 8, "task action rules exist");
  for (const [, sel, body] of rules) {
    assert.doesNotMatch(body, /background(-color)?\s*:(?!\s*transparent)/, `${sel.trim()} has a fill`);
    assert.doesNotMatch(body, /border-radius\s*:\s*(999|50%)|gradient|glow|text-shadow|filter\s*:/, sel.trim());
  }
  assert.match(css, /\.vb-taskbar \{[^}]*box-shadow: inset 0 1px 0 var\(--vb-line\)/, "one 1px hairline");
  const js = await readFile(new URL("../dist/board-viewer.mjs", import.meta.url), "utf8");
  assert.match(js, /vb-taskbar/);
  assert.doesNotMatch(js, /type="submit"/, "sandboxed frames block form submission: buttons submit by click");
});

test("lease helpers: seconds from lease / ttl / leaseMs; labels from object, k=v, or list", async () => {
  const { leaseSeconds, labelObject } = await import("../lib/tasks.mjs");
  assert.equal(leaseSeconds({ lease: 90 }), 90);
  assert.equal(leaseSeconds({ ttl: "15m" }), 900);
  assert.equal(leaseSeconds({ leaseMs: 45_500 }), 46);
  assert.equal(leaseSeconds({}), undefined);
  assert.deepEqual(labelObject("step=fix,priority=high"), { step: "fix", priority: "high" });
  assert.deepEqual(labelObject(["step=fix"]), { step: "fix" });
  assert.deepEqual(labelObject({ step: 1 }), { step: "1" });
  assert.equal(labelObject(""), undefined);
});

test("hosted ids and raw actor ids read short; the full id stays available", async () => {
  const { shortId, actorLabel, trimOpaque } = await import("../lib/blocks.mjs");
  assert.equal(shortId("16"), "16");
  assert.equal(shortId("msg_24a3b3f9-4d9b-4b19-8a11-078637a084a3_1"), "24a3b3");
  assert.equal(shortId("24a3b3f9-4d9b-4b19-8a11-078637a084a3"), "24a3b3");
  assert.equal(actorLabel("vercel:user:04lzwkEAqqDNzBbIcwbzhYNh"), "04lzwk…");
  assert.equal(actorLabel("vercel:user:u_1+claude"), "claude");
  assert.equal(actorLabel("board:client:ada"), "ada");
  assert.equal(trimOpaque("release-notes-writer"), "release-notes-writer", "words with dashes are names, not ids");
  const m = normalizeMessage({ id: "msg_x", text: "hi", by: { actor: "vercel:user:04lzwkEAqqDNzBbIcwbzhYNh" } });
  assert.equal(m.author.name, "04lzwk…");
  assert.equal(m.author.id, "vercel:user:04lzwkEAqqDNzBbIcwbzhYNh");
  assert.equal(filterThreads([toThread({ id: "1", text: "x", by: { actor: "vercel:user:04lzwkEAqqDNzBbIcwbzhYNh" } })], { by: "04lzwkEAqqDNzBbIcwbzhYNh" }).length, 1, "filters still match the full id");
  const html = renderTask({ state: "waiting", owner: "vercel:user:04lzwkEAqqDNzBbIcwbzhYNh", needs: ["task_9f8e7d6c-1111-2222-3333-444455556666"] });
  assert.match(html, /title="vercel:user:04lzwkEAqqDNzBbIcwbzhYNh">04lzwk…</);
  assert.match(html, /title="#task_9f8e7d6c-[^"]+">#9f8e7d</);
});

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createAppServer } from "../server.mjs";
import { createMemoryAdapter } from "../lib/adapter.mjs";
import { seedDemoBoard } from "../lib/demo.mjs";

let app;
before(async () => {
  app = createAppServer({ adapter: await createMemoryAdapter({ seed: seedDemoBoard }) });
});
const rpc = (method, params) => app.handle({ jsonrpc: "2.0", id: 1, method, params });

test("initialize declares tools + resources", async () => {
  const r = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.deepEqual(Object.keys(r.result.capabilities).sort(), ["resources", "tools"]);
  assert.equal(r.result.protocolVersion, "2025-06-18");
});

test("tool _meta: inline has no entrypoints; view_board has aux_pane + global 'Vercel Board'; app-only tools hidden", async () => {
  const { tools } = (await rpc("tools/list")).result;
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  const taskTools = ["vb_task_block", "vb_task_cancel", "vb_task_claim", "vb_task_claims", "vb_task_complete", "vb_task_create", "vb_task_fail", "vb_task_list", "vb_task_needs", "vb_task_reopen", "vb_task_release", "vb_task_renew", "vb_task_unblock"];
  assert.deepEqual(Object.keys(by).sort(), ["show_board_inline", "vb_feed", "vb_post", "vb_react", ...taskTools, "vb_thread", "vb_watch", "view_board"].sort());
  // Task tools are for agents and the app alike: no app-only visibility, and lease writes take only taskId.
  for (const n of taskTools) assert.equal(by[n]._meta?.ui?.visibility, undefined, n);
  for (const n of ["vb_task_renew", "vb_task_release", "vb_task_complete"]) assert.deepEqual(by[n].inputSchema.required, ["taskId"], n);
  assert.ok(by.vb_task_claim.inputSchema.properties.ready && by.vb_task_claim.inputSchema.properties.leaseMs && by.vb_task_claim.inputSchema.properties.ttl);
  assert.deepEqual(by.vb_task_block.inputSchema.required, ["taskId", "reason"]);
  assert.equal(by.show_board_inline._meta.ui.resourceUri, "ui://vb/board");
  assert.equal(by.show_board_inline._meta["com.google.antigravity/ui"], undefined);
  assert.deepEqual(by.view_board._meta["com.google.antigravity/ui"].entrypoints, [{ type: "aux_pane", title: "Vercel Board" }, { type: "global", title: "Vercel Board" }]);
  for (const n of ["vb_feed", "vb_thread", "vb_post", "vb_react", "vb_watch"]) assert.deepEqual(by[n]._meta.ui.visibility, ["app"], n);
  for (const n of ["show_board_inline", "view_board"]) assert.ok(by[n].inputSchema.properties.spec, n);
  for (const n of ["show_board_inline", "view_board", "vb_feed"]) assert.ok(by[n].inputSchema.properties.lens.enum.includes("overview"), n);
});

test("resources/read serves the single-file app", async () => {
  const r = await rpc("resources/read", { uri: "ui://vb/board" });
  const c = r.result.contents[0];
  assert.equal(c.mimeType, "text/html;profile=mcp-app");
  assert.ok(c.text.length > 100_000 && c.text.length < 10 * 1024 * 1024);
  assert.match(c.text, /font\/woff2;base64/);
  assert.equal((await rpc("resources/read", { uri: "ui://nope" })).error.code, -32002);
});

test("view_board {} opens the default channel; every lens works", async () => {
  const r = await app.callTool("view_board", {});
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(r.structuredContent.channel, "general");
  assert.ok(r.structuredContent.threads.length >= 2);
  const t = r.structuredContent.threads.find((x) => x.replyCount === 2);
  assert.equal(t.replies.length, 2);
  assert.equal(t.reactions.find((x) => x.emoji === "eyes").count, 2);
  for (const lens of ["overview", "feed", "tasks", "threads", "attachments"]) {
    const v = await app.callTool("show_board_inline", { channel: "work", lens });
    assert.equal(v.structuredContent.lens, lens);
  }
  const tasks = (await app.callTool("show_board_inline", { channel: "work", lens: "tasks" })).structuredContent.tasks;
  assert.deepEqual(new Set(tasks.list.map((x) => x.task.state)), new Set(["claimed", "waiting", "blocked", "ready", "completed"]));
  const files = (await app.callTool("show_board_inline", { lens: "attachments" })).structuredContent.attachments;
  assert.deepEqual(files.map((f) => f.name).sort(), ["checkout-after.png", "latency.txt"]);
  const bad = await app.callTool("show_board_inline", { lens: "crew" });
  assert.equal(bad.structuredContent.lens, "feed");
});

test("built-in schemas reach the view as blocks", async () => {
  const v = (await app.callTool("show_board_inline", { channel: "deploys" })).structuredContent;
  const schemas = v.threads.flatMap((t) => [...t.blocks, ...t.replies.flatMap((r) => r.blocks)]).map((b) => `${b.schema}@${b.version}`);
  assert.ok(schemas.includes("git-commit@1") && schemas.includes("vercel-deployment@1") && schemas.includes("sandbox@1"), schemas.join());
  assert.ok(v.threads.every((t) => !t.text.includes("```")), "fences stripped");
});

test("viewSpec@1 resolves sections and falls back safely", async () => {
  const r = await app.callTool("show_board_inline", {
    spec: { title: "Ops", layout: "split", blocks: [{ type: "status-strip", channel: "work" }, { type: "task-list", channel: "work", filter: "open" }, { type: "thread-focus", messageId: "2" }, { type: "attachment-strip" }, { type: "gantt" }] },
  });
  const v = r.structuredContent;
  assert.deepEqual(v.sections.map((s) => s.type), ["status-strip", "task-list", "thread-focus", "attachment-strip", "feed"]);
  assert.equal(v.sections[0].status.tasks.open, 4);
  assert.equal(v.sections[1].threads.length, 4);
  assert.equal(v.sections[2].thread.id, "2");
  assert.equal(v.sections[3].attachments.length, 2);
  assert.equal(v.sections[4].fallbackFrom, "gantt");
  assert.match(r.content[0].text, /unknown type "gantt"/);
  const missing = (await app.callTool("show_board_inline", { spec: { blocks: [{ type: "thread-focus", messageId: "99999" }] } })).structuredContent;
  assert.equal(missing.sections[0].thread, null);
});

test("app-only writes: post, reply, react, thread, watch", async () => {
  const w1 = (await app.callTool("vb_watch", { channel: "general" })).structuredContent;
  const posted = await app.callTool("vb_post", { channel: "general", text: "from the view" });
  assert.ok(posted.structuredContent.threads.some((t) => t.text === "from the view"));
  const root = posted.structuredContent.threads.find((t) => t.text === "from the view");
  const replied = await app.callTool("vb_post", { channel: "general", messageId: root.id, text: "a reply" });
  assert.equal(replied.structuredContent.threads.find((t) => t.id === root.id).replies[0].text, "a reply");
  const reacted = await app.callTool("vb_react", { channel: "general", messageId: root.id, emoji: "tada" });
  assert.equal(reacted.structuredContent.threads.find((t) => t.id === root.id).reactions[0].emoji, "party");
  const th = await app.callTool("vb_thread", { messageId: root.id });
  assert.equal(th.structuredContent.thread.replies.length, 1);
  const w2 = (await app.callTool("vb_watch", { channel: "general", since: w1.token })).structuredContent;
  assert.equal(w2.changed, true);
  const w3 = (await app.callTool("vb_watch", { channel: "general", since: w2.token })).structuredContent;
  assert.equal(w3.changed, false);
  assert.ok((await app.callTool("vb_post", { text: "" })).isError);
  assert.ok((await app.callTool("vb_thread", { messageId: "424242" })).isError);
  assert.ok((await app.callTool("show_board_inline", { board: "elsewhere" })).isError);
});

test("task tools on the demo board: list, claim, view lease (no token), complete; the view carries taskTools", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createClaimStore } = await import("../lib/claim-store.mjs");
  const store = createClaimStore({ file: join(mkdtempSync(join(tmpdir(), "vb-st-")), "claims.json") });
  const a = createAppServer({ adapter: await createMemoryAdapter({ seed: seedDemoBoard }), claimStore: store });
  const ready = (await a.callTool("vb_task_list", { channel: "work", ready: true })).structuredContent.tasks;
  assert.ok(ready.length >= 1);
  // The demo's tasks are ada's: a ready claim takes another owner's only when `from` names them.
  const none = await a.callTool("vb_task_claim", { ready: true, channel: "work", label: { step: "ci" } });
  assert.equal(none.structuredContent.nothingReady, true);
  const owner = ready.find((t) => t.labels.step === "ci").owner;
  const c = await a.callTool("vb_task_claim", { ready: true, channel: "work", label: { step: "ci" }, from: [owner] });
  assert.ok(!c.isError, c.content[0].text);
  assert.equal(c.structuredContent.task.title, "Quarantine flaky cart.spec.ts");
  const v = (await a.callTool("vb_feed", { channel: "work", lens: "tasks" })).structuredContent;
  assert.equal(v.taskTools, true);
  assert.deepEqual(v.claims.map((x) => x.taskId), [c.structuredContent.taskId]);
  assert.doesNotMatch(JSON.stringify(v), /"token"/);
  const done = await a.callTool("vb_task_complete", { taskId: c.structuredContent.taskId, result: "quarantined" });
  assert.equal(done.structuredContent.task.state, "completed");
  assert.match(done.content[0].text, /^complete #\d+: #\d+ completed/);
});

// End-to-end over stdio JSON-RPC: spawns the real server
// against an in-memory @vercel/board seeded with demo content.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const claimsDir = mkdtempSync(join(tmpdir(), "vb-stdio-"));
const servers = [["source", `${root}server.mjs`]];

function client(entry) {
  const child = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH, VB_MEMORY: "1", VB_SEED: "demo", VB_APP_HTML: `${root}dist/board-view.html`, VB_CLAIMS_FILE: join(claimsDir, "claims.json") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 15000);
      waiting.set(n, (m) => (clearTimeout(t), resolve(m)));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    });
  return { call, close: () => child.kill() };
}

for (const [name, entry] of servers) {
  test(`stdio smoke: ${name}`, async () => {
    const c = client(entry);
    try {
      const init = await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
      assert.equal(init.result.serverInfo.name, "vb-mcp-app");
      const tools = (await c.call("tools/list")).result.tools.map((t) => t.name);
      assert.equal(tools.length, 20);
      assert.ok(tools.includes("vb_task_claim") && tools.includes("vb_task_renew"));
      const res = (await c.call("resources/read", { uri: "ui://vb/board" })).result.contents[0];
      assert.equal(res.mimeType, "text/html;profile=mcp-app");
      const inline = (await c.call("tools/call", { name: "show_board_inline", arguments: {} })).result;
      assert.ok(!inline.isError, inline.content?.[0]?.text);
      assert.equal(inline.structuredContent.channel, "general");
      const pane = (await c.call("tools/call", { name: "view_board", arguments: { channel: "work", lens: "tasks" } })).result;
      assert.equal(pane.structuredContent.tasks.counts.open, 4);
      const spec = (await c.call("tools/call", { name: "show_board_inline", arguments: { spec: { blocks: [{ type: "status-strip" }, { type: "nope" }] } } })).result;
      assert.deepEqual(spec.structuredContent.sections.map((s) => s.type), ["status-strip", "feed"]);
      const post = (await c.call("tools/call", { name: "vb_post", arguments: { channel: "general", text: "smoke" } })).result;
      assert.ok(post.structuredContent.threads.some((t) => t.text === "smoke"));
      const ready = (await c.call("tools/call", { name: "vb_task_list", arguments: { channel: "work", ready: true } })).result.structuredContent.tasks;
      const claim = (await c.call("tools/call", { name: "vb_task_claim", arguments: { taskId: ready[0].id } })).result;
      assert.equal(claim.structuredContent.lease.epoch, 1, claim.content[0].text);
      const renew = (await c.call("tools/call", { name: "vb_task_renew", arguments: { taskId: ready[0].id } })).result;
      assert.ok(!renew.isError, renew.content[0].text);
      const lost = (await c.call("tools/call", { name: "vb_task_complete", arguments: { taskId: ready[0].id, epoch: 9, token: "stale" } })).result;
      assert.equal(lost.structuredContent.error.code, "claim_lost");
      const still = (await c.call("tools/call", { name: "vb_task_claims", arguments: {} })).result.structuredContent.claims;
      assert.equal(still.length, 1, "a caller's bad token doesn't forget the claim this server holds");
      assert.equal((await c.call("tools/call", { name: "vb_task_release", arguments: { taskId: ready[0].id } })).result.structuredContent.task.state, "ready");
      assert.equal((await c.call("bogus/method")).error.code, -32601);
    } finally {
      c.close();
    }
  });
}

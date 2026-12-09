#!/usr/bin/env node
// Local dev host on :43247 (override with VB_DEV_PORT). Open / for an index of views.
//   /                 the MCP App in a real AppBridge host: ?theme=dark|light &mode=pane &lens= &channel= &spec=<json> &w=640
//   /component        mountBoardView() on a plain page (no MCP): ?theme= &mode=embed|inline &lens= &channel=
// Board: in-memory demo by default; VB_DEV_LIVE=1 uses the environment (BOARD_URL, VERCEL_TEAM, vb serve).
//   --demo            the recorded dry run: a real local board over HTTP + step controls (scripts/demo-dry-run.mjs)
// HTTP bridge (what the browser and scripts call):
//   POST /rpc                   JSON-RPC to the MCP server (tools/call for every tool, vb_task_* included)
//   POST /tasks/<op>            { taskId, ... } -> vb_task_<op> (list, create, claim, renew, release, block,
//                               unblock, complete, fail, cancel, needs, reopen, claims); answers structuredContent
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { realpathSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createAppServer } from "./server.mjs";
import { createMemoryAdapter } from "./lib/adapter.mjs";
import { seedDemoBoard } from "./lib/demo.mjs";

const here = (p) => new URL(p, import.meta.url).pathname;
const esc = (s) => s.replace(/<\/script/gi, "<\\/script");
const TASK_HTTP_OPS = new Set(["list", "create", "claim", "renew", "release", "block", "unblock", "complete", "fail", "cancel", "needs", "reopen", "claims"]);

/**
 * Start the dev host. `getApp()` is read per request, so a caller can swap the MCP server under a
 * live page (the dry run's "restart" step does). `extra(req, res, url)` may answer a request first.
 */
/** The first thing a new user should see: the inline card, light, on the overview. */
export const START_PATH = "/?theme=light&lens=overview&channel=work&w=640";

export async function startDevHost({ port = Number(process.env.VB_DEV_PORT || 43247), getApp, extra, links = [], note } = {}) {
const hostJs = (await build({ entryPoints: [here("./dev/host.js")], bundle: true, format: "esm", write: false, target: "es2022" })).outputFiles[0].text;

const hostPage = `<!DOCTYPE html><meta charset="utf-8"><title>vb MCP App dev host</title>
<style>body{margin:0;font:12px system-ui;display:grid;grid-template-columns:minmax(320px,var(--w,640px)) 1fr;height:100vh}
#wrap{padding:24px 20px;overflow:auto}iframe{display:block;width:100%;border:0;background:transparent}
pre{margin:0;padding:12px;overflow:auto;white-space:pre-wrap;color:#888;font:11px ui-monospace,monospace}
body[data-shot] {grid-template-columns:1fr} body[data-shot] pre{display:none}</style>
<div id="wrap"><iframe id="app" sandbox="allow-scripts allow-popups"></iframe></div><pre id="log"></pre>
<script>const q=new URLSearchParams(location.search);document.documentElement.style.setProperty("--w",(q.get("w")||640)+"px");if(q.get("shot"))document.body.dataset.shot="1"</script>
<script type="module">${esc(hostJs)}</script>`;

const link = (href, label, note) => `<li><a href="${href}">${label}</a><span>${note}</span></li>`;
const indexPage = () => `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>vb-mcp-app dev host</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#0a0a0a;font:14px/1.55 Geist,Inter,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(600px,90vw)}h1{font-size:17px;font-weight:600;letter-spacing:-.015em;margin:0 0 4px}p{margin:0 0 20px;color:#737373}
ul{list-style:none;margin:0;padding:0;border:1px solid rgba(0,0,0,.08);border-radius:10px;background:#fff}li{display:flex;justify-content:space-between;gap:16px;padding:10px 14px}li+li{border-top:1px solid rgba(0,0,0,.08)}
a{color:#0a0a0a;text-decoration:none;font-weight:500}a:hover{text-decoration:underline;text-underline-offset:3px}span{color:#737373;font-size:12.5px;font-family:ui-monospace,monospace}
@media (prefers-color-scheme:dark){body{background:#000;color:#ededed}a{color:#ededed}span,p{color:#8a8a8a}ul{background:#0a0a0a;border-color:rgba(255,255,255,.08)}li+li{border-color:rgba(255,255,255,.08)}}
code{font:12px ui-monospace,monospace}
.start{display:block;margin:0 0 22px;padding:18px 20px;border:1px solid rgba(0,0,0,.1);border-radius:12px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px -12px rgba(0,0,0,.12)}
.start:hover{text-decoration:none;border-color:rgba(0,0,0,.22)}.start b{display:block;font-size:15px;font-weight:600;letter-spacing:-.01em}.start em{display:block;font-style:normal;color:#737373;font-size:13px;margin-top:2px}
.start i{float:right;font-style:normal;color:#737373}h2{font-size:11px;font-weight:500;text-transform:uppercase;letter-spacing:.06em;color:#8a8a8a;margin:0 0 8px}
@media (prefers-color-scheme:dark){.start{background:#0a0a0a;border-color:rgba(255,255,255,.1)}.start em,.start i{color:#8a8a8a}}</style>
<main><h1>vb-mcp-app</h1><p>${note || (getApp().adapter.mode === "memory" ? "Demo board in memory." : `Live board: <code>${getApp().adapter.label}</code> (${getApp().adapter.mode}).`)} The MCP App runs in a real AppBridge host; the component runs bare.</p>
<a class="start" href="${START_PATH}${getApp().adapter.mode === "memory" ? "" : "&board=demo"}"><i>→</i><b>Start here: the inline card</b><em>What <code>/board</code> shows inside your ADE, on a demo board.</em></a>
<h2>Every view</h2><ul>
${links.join("\n")}
${link("/?theme=dark&lens=overview&channel=work&w=640", "Inline · dark", "show_board_inline, overview, 640px")}
${link("/?theme=light&lens=overview&channel=work&w=640", "Inline · light", "show_board_inline, overview, 640px")}
${link("/?theme=dark&lens=tasks&channel=work&w=600", "Inline · tasks", "leases + quiet actions, dark")}
${link("/?theme=light&w=560", "Inline · feed", "560px, light")}
${link("/component?mode=inline&theme=dark", "Inline card · component", "mountBoardView mode=inline, centered")}
${link("/component?mode=inline&theme=light", "Inline card · component light", "mountBoardView mode=inline, centered")}
${link("/?theme=dark&mode=pane&w=1280", "Side pane", "view_board, wide with inspector")}
${link(`/?theme=dark&mode=pane&w=1280&spec=${encodeURIComponent(JSON.stringify({ title: "Release ops", layout: "split", blocks: [{ type: "status-strip", channel: "work" }, { type: "task-list", channel: "work", filter: "open" }, { type: "attachment-strip" }, { type: "feed", channel: "deploys", limit: 3 }] }))}`, "viewSpec@1", "split layout")}
${link("/component?theme=light", "mountBoardView", "the bare component")}
</ul></main>`;

const componentPage = (q) => `<!DOCTYPE html><meta charset="utf-8"><title>mountBoardView demo</title>
<link rel="stylesheet" href="/dist/board-viewer.css">
<style>html,body{margin:0;height:100%;background:${q.get("mode") === "inline" ? (q.get("theme") === "light" ? "#f4f4f5" : "#161618") : q.get("theme") === "light" ? "#fafafa" : "#000000"}}
#board{height:100vh;padding:20px;box-sizing:border-box}
body[data-mode="inline"]{display:grid;place-items:center}body[data-mode="inline"] #board{height:auto;width:min(${Number(q.get("w")) || 640}px,calc(100vw - 40px));padding:0}</style>
<div id="board"></div>
<script>document.body.dataset.mode=new URLSearchParams(location.search).get("mode")||"embed"</script>
<script type="module">
import { mountBoardView, registerBlockRenderer } from "/dist/board-viewer.mjs";
import { scoutRenderers } from "/dist/scout-blocks.mjs";
const q = new URLSearchParams(location.search);
const rpc = async (name, args) => (await (await fetch("/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result.structuredContent;
const args = Object.fromEntries(["channel", "lens"].filter((k) => q.get(k)).map((k) => [k, q.get(k)]));
if (!args.lens) args.lens = "overview";
if (!args.channel && q.get("mode") === "inline") args.channel = "work";
const view = mountBoardView(document.getElementById("board"), {
  theme: q.get("theme") || "auto", mode: q.get("mode") || "embed", title: "Vercel Board",
  renderers: q.get("raw") === "1" ? {} : scoutRenderers,
  onAction: async (a) => {
    if (a.type === "refresh" || a.type === "switch") return rpc("vb_feed", { channel: a.channel, lens: a.lens });
    if (a.type === "thread") return rpc("vb_thread", { messageId: a.messageId });
    if (a.type === "post") return rpc("vb_post", { channel: a.channel, text: a.text });
    if (a.type === "reply") return rpc("vb_post", { channel: a.channel, messageId: a.messageId, text: a.text });
    if (a.type === "react") return rpc("vb_react", a);
    if (a.type === "task" || a.type === "task-create") {
      const name = a.type === "task" ? "vb_task_" + a.op : "vb_task_create";
      const args = a.type === "task" ? { taskId: a.taskId, reason: a.reason, kind: a.kind, result: a.result } : { channel: a.channel, title: a.title, needs: a.needs };
      const res = (await (await fetch("/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result;
      if (res.isError) {
        view.update(await rpc("vb_feed", { channel: view.state.view?.channel, lens: view.state.lens }));
        throw new Error(res.structuredContent?.error?.message || res.content[0].text);
      }
      return rpc("vb_feed", { channel: view.state.view?.channel, lens: view.state.lens });
    }
  },
});
view.update(await rpc("vb_feed", args));
view.setStatus({ state: "live" });
window.vbView = view; // dev page only: lets screenshots stage states (several boards, open menus)
document.body.dataset.ready = "1";
</script>`;

const readBody = async (req) => {
  let body = "";
  for await (const c of req) body += c;
  return body;
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (extra && (await extra(req, res, url))) return;
  if (req.method === "POST" && url.pathname === "/rpc") {
    const body = await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await getApp().handle(JSON.parse(body))));
    return;
  }
  const taskOp = req.method === "POST" && url.pathname.match(/^\/tasks\/([a-z]+)$/)?.[1];
  if (taskOp && TASK_HTTP_OPS.has(taskOp)) {
    const body = await readBody(req);
    const r = await getApp().callTool(`vb_task_${taskOp}`, body ? JSON.parse(body) : {});
    res.writeHead(r.isError ? (r.structuredContent?.error?.status || 400) : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(r.isError ? { ok: false, error: r.structuredContent?.error || { message: r.content[0].text } } : r.structuredContent));
    return;
  }
  if (url.pathname.startsWith("/dist/")) {
    const f = await readFile(here(`.${url.pathname}`)).catch(() => null);
    res.writeHead(f ? 200 : 404, { "content-type": url.pathname.endsWith(".css") ? "text/css" : "text/javascript" });
    res.end(f || "");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(url.pathname === "/component" ? componentPage(url.searchParams) : url.pathname === "/" && !url.search ? indexPage() : hostPage);
});
// A busy port isn't an error: take the next free one (up to 20 tries), and say so.
for (let p = port, tries = 0; ; p++, tries++) {
  const err = await new Promise((r) => {
    server.once("error", r);
    server.listen(p, "127.0.0.1", () => (server.off("error", r), r(null)));
  });
  if (!err) break;
  if (err.code !== "EADDRINUSE" || port === 0 || tries >= 20) throw err;
}
const bound = server.address().port;
if (port && bound !== port) console.log(`  Port ${port} is busy, so vb-board is using ${bound}.`);
return { server, port: bound, url: `http://127.0.0.1:${bound}`, close: () => (server.closeAllConnections?.(), new Promise((r) => server.close(r))) };
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  if (process.argv.includes("--demo")) {
    await import("./scripts/demo-dry-run.mjs");
  } else {
    // The demo board's claims live in a throwaway file, never in the real ~/.config/vb-board store.
    if (process.env.VB_DEV_LIVE !== "1" && !process.env.VB_CLAIMS_FILE) process.env.VB_CLAIMS_FILE = join(mkdtempSync(join(tmpdir(), "vb-dev-")), "claims.json");
    const adapter = process.env.VB_DEV_LIVE === "1" ? undefined : await createMemoryAdapter({ seed: seedDemoBoard });
    const app = createAppServer({ adapter });
    const host = await startDevHost({ getApp: () => app });
    const start = `${host.url}${START_PATH}${app.adapter.mode === "memory" ? "" : "&board=demo"}`;
    console.log(`\n  vb-board is running.\n\n  Start here (the inline card):  ${start}\n  Every view:                    ${host.url}/\n\n  [${app.adapter.mode}]  Ctrl-C to stop.\n`);
    if (process.argv.includes("--open")) {
      const { spawn } = await import("node:child_process");
      const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
      spawn(cmd, [start], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
    }
  }
}

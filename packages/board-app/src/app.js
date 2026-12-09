/**
 * The MCP App (ui://vb/board): mountBoardView() inside an @modelcontextprotocol/ext-apps App.
 *
 * Host -> view: tool input/result for show_board_inline / view_board, theme, container size.
 * View -> server (app-only tools): vb_feed (switch/refresh), vb_thread, vb_post, vb_react, vb_watch.
 * Task actions call the vb_task_* tools (claim, renew, block, unblock, complete, release, reopen,
 * create), then refetch the view. A claim_lost answer surfaces as the toast's text.
 * Live: probe vb_watch every watch.intervalMs and refetch only when the token changes.
 */
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { mountBoardView } from "./mount.js";

const FULL_REFRESH_EVERY = 6;
const app = new App({ name: "Vercel Board", version: "0.1.0" }, {});
let current = null; // last View
let request = {}; // args to re-fetch with: { board, channel, lens, spec, limit }
let watchToken = "";
let ticks = 0;
let timer = null;

const prefersLight = () => window.matchMedia?.("(prefers-color-scheme: light)").matches;
const view = mountBoardView(document.getElementById("root"), {
  theme: prefersLight() ? "light" : "dark",
  mode: "inline",
  title: "Vercel Board",
  onAction,
});

async function call(name, args) {
  const res = await app.callServerTool({ name, arguments: stripUndefined(args) });
  if (res?.isError) throw Object.assign(new Error(errorText(res.structuredContent?.error) || res.content?.[0]?.text || `${name} failed`), { info: res.structuredContent?.error });
  return res.structuredContent;
}

/** A short line for the toast; the full message stays in the tool result. */
function errorText(e) {
  if (!e) return "";
  const who = (id) => String(id || "").split(/[:+]/).pop();
  if (e.code === "claim_lost") return `Claim lost on #${e.taskId}: epoch ${e.epoch ?? "?"} is over${e.holder ? `, ${who(e.holder)} holds epoch ${e.currentEpoch}` : e.state ? `, task is ${e.state}` : ""}`;
  if (e.code === "claim_not_held") return `No claim held on #${e.taskId}`;
  return e.message;
}

const TASK_OPS = new Set(["claim", "renew", "block", "unblock", "complete", "release", "fail", "reopen", "cancel"]);
/** A task tool, then the view again: the answer's lease shows in the refreshed view. */
async function task(name, args) {
  let out;
  try {
    out = await call(name, { board: request.board, ...args });
  } catch (e) {
    // The board's answer may have changed what's true (a lost claim, a task someone else took): refetch, then say why.
    await call("vb_feed", { ...request, lens: view.state.lens }).then((v) => view.update(accept(v))).catch(() => {});
    throw e;
  }
  const v = await call("vb_feed", { ...request, lens: view.state.lens });
  accept(v);
  return Object.assign(v, { lease: out.lease, taskResult: out });
}
const stripUndefined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined && v !== ""));

async function onAction(a) {
  const base = { board: request.board, lens: view.state.lens, spec: request.spec };
  switch (a.type) {
    case "lens":
      request.lens = a.lens;
      return;
    case "refresh":
      return load({ ...request, lens: view.state.lens });
    case "switch":
      // A switch leaves any agent-authored spec behind: the user is navigating.
      return load({ board: a.board ?? request.board, channel: a.channel, lens: a.lens || view.state.lens });
    case "thread":
      return call("vb_thread", { board: request.board, messageId: a.messageId });
    case "post":
      return accept(await call("vb_post", { ...base, channel: a.channel, text: a.text }));
    case "reply":
      return accept(await call("vb_post", { ...base, channel: current?.channel, messageId: a.messageId, text: a.text }));
    case "react":
      return accept(await call("vb_react", { ...base, channel: current?.channel, messageId: a.messageId, emoji: a.emoji, remove: a.remove }));
    case "task":
      if (!TASK_OPS.has(a.op)) return;
      return task(`vb_task_${a.op}`, { taskId: a.taskId, reason: a.reason, kind: a.kind, result: a.result });
    case "task-create":
      return task("vb_task_create", { channel: a.channel || current?.channel, title: a.title, body: a.body, needs: a.needs });
    case "open-board": {
      // Fullscreen where the host offers it; otherwise ask the conversation for the side pane (view_board).
      const modes = app.getHostContext()?.availableDisplayModes || [];
      if (modes.includes("fullscreen")) {
        const r = await app.requestDisplayMode({ mode: "fullscreen" });
        if ((r?.mode ?? "fullscreen") === "fullscreen") view.setExpanded(modes.includes("inline"));
        return;
      }
      if (app.getHostCapabilities()?.message) {
        await app.sendMessage({ role: "user", content: [{ type: "text", text: `Open #${a.channel || current?.channel || ""} on the board in the side pane (view_board, lens ${a.lens || "overview"}).` }] });
        view.toast("Asked for the side pane");
        return;
      }
      view.toast("Ask for view_board to open the side pane");
      return;
    }
    case "close-board":
      const r = await app.requestDisplayMode({ mode: "inline" });
      if ((r?.mode ?? "inline") === "inline") view.setExpanded(false);
      return;
    case "open-link":
      if (app.getHostCapabilities()?.openLinks) await app.openLink({ url: a.url });
      return;
  }
}

async function load(args) {
  view.setStatus({ state: "syncing" });
  try {
    return accept(await call("vb_feed", args));
  } catch (e) {
    view.setStatus({ state: "error", text: "Offline" });
    throw e;
  }
}

function accept(v) {
  if (!v?.threads) return v;
  current = v;
  request = { ...v.request };
  view.setStatus({ state: "live", text: "" });
  schedule(v.watch);
  return v;
}

function schedule(watch) {
  clearInterval(timer);
  if (!watch?.tool) return;
  watchToken = "";
  ticks = 0;
  timer = setInterval(tick, Math.max(5000, watch.intervalMs || 20000));
}

async function tick() {
  if (document.hidden || !current) return;
  ticks++;
  try {
    const w = await call("vb_watch", { board: request.board, channel: current.channel, since: watchToken });
    const first = !watchToken;
    watchToken = w.token;
    if ((!first && w.changed) || ticks % FULL_REFRESH_EVERY === 0) view.update(await call("vb_feed", { ...request, lens: view.state.lens }).then(accept));
    else view.setStatus({ state: "live", text: "" });
  } catch {
    view.setStatus({ state: "error", text: "Reconnecting" });
  }
}

/* ── Host wiring: handlers before connect ───────────────────────────────── */

let surfaceSet = false;
function applyContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    view.setTheme(ctx.theme === "light" ? "light" : "dark");
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  // Inline frames get containerDimensions.maxHeight; the side pane and global view fill their container.
  if ("containerDimensions" in ctx || "displayMode" in ctx || !surfaceSet) {
    surfaceSet = true;
    const all = { ...app.getHostContext(), ...ctx }; // a change notice may carry only the fields that changed
    const inline = all.displayMode !== "fullscreen" && Boolean(all.containerDimensions && "maxHeight" in all.containerDimensions);
    document.body.dataset.surface = inline ? "inline" : "pane";
    view.setMode(inline ? "inline" : "pane");
    // Full screen in a host that can return to the conversation: offer "Back to chat".
    view.setExpanded(all.displayMode === "fullscreen" && (all.availableDisplayModes || []).includes("inline"));
  }
}

app.ontoolinput = () => {
  view.setStatus({ state: "syncing", text: "Loading" });
};
app.ontoolresult = (result) => {
  if (result?.isError || !result?.structuredContent?.threads) {
    view.setError(result?.content?.[0]?.text || "The board did not return a view.");
    view.setStatus({ state: "error" });
    return;
  }
  view.update(accept(result.structuredContent));
};
app.ontoolcancelled = () => view.setStatus({ state: "idle" });
app.onhostcontextchanged = applyContext;

await app.connect();
applyContext(app.getHostContext());

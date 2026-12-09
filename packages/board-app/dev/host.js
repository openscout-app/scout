// Minimal MCP Apps host: iframe + AppBridge, tool calls proxied to the server over POST /rpc.
// ui/initialize -> tool input -> tool result -> app-only tools/call, as Antigravity does.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

const q = new URLSearchParams(location.search);
const theme = q.get("theme") === "light" ? "light" : "dark";
const pane = q.get("mode") === "pane";
const args = {};
for (const k of ["board", "channel", "lens"]) if (q.get(k)) args[k] = q.get(k);
if (q.get("spec")) args.spec = JSON.parse(q.get("spec"));
const toolName = q.get("tool") || (pane ? "view_board" : "show_board_inline");
const log = (...a) => (document.getElementById("log").textContent += a.join(" ") + "\n");

let rid = 0;
async function rpc(method, params) {
  const r = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) });
  const body = await r.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

document.body.style.background = pane ? (theme === "dark" ? "#000000" : "#fafafa") : theme === "dark" ? "#161618" : "#f4f4f5";
document.body.dataset.theme = theme;
const frame = document.getElementById("app");
frame.style.height = pane ? "100%" : "150px";
const html = (await rpc("resources/read", { uri: "ui://vb/board" })).contents[0].text;
const hostContext = { theme, platform: "web", displayMode: "inline", availableDisplayModes: pane ? ["inline"] : ["inline", "fullscreen"], ...(pane ? {} : { containerDimensions: { maxHeight: 800 } }) };
const bridge = new AppBridge(null, { name: "vb-dev-host", version: "0" }, { serverTools: {}, openLinks: {}, message: { text: {} }, updateModelContext: { text: {} } }, { hostContext });
// Full screen, as Codex and ChatGPT show it: the frame fills the window until the app asks to go back.
bridge.onrequestdisplaymode = async ({ mode }) => {
  log("requestDisplayMode", mode);
  const full = mode === "fullscreen";
  Object.assign(frame.style, full ? { position: "fixed", inset: "0", width: "100%", height: "100%", zIndex: "10" } : { position: "", inset: "", width: "", zIndex: "", height: "150px" });
  bridge.setHostContext({ ...hostContext, displayMode: full ? "fullscreen" : "inline", containerDimensions: full ? { height: innerHeight } : { maxHeight: 800 } });
  return { mode: full ? "fullscreen" : "inline" };
};
bridge.oncalltool = async (p) => (log("tools/call", p.name, JSON.stringify(p.arguments)), rpc("tools/call", p));
bridge.onopenlink = async ({ url }) => (log("openLink", url), {});
bridge.onsizechange = ({ height }) => {
  if (!pane && height) frame.style.height = Math.min(800, height) + "px";
};
bridge.oninitialized = async () => {
  await bridge.sendToolInput({ arguments: args });
  const result = await rpc("tools/call", { name: toolName, arguments: args });
  log("model sees:\n" + result.content[0].text);
  await bridge.sendToolResult(result);
  document.body.dataset.ready = "1";
};
await bridge.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow));
frame.srcdoc = html;

/**
 * Self-contained Paper / HUD Carbon HTML pages for the Vercel Board switchboard.
 */

const SCOUT_RING = "M103.01 13.21 Q112 8 120.99 13.21 L198.01 57.79 Q207 63 207 73.39 L207 162.61 Q207 173 198.01 178.21 L120.99 222.79 Q112 228 103.01 222.79 L25.99 178.21 Q17 173 17 162.61 L17 73.39 Q17 63 25.99 57.79 Z";
const SCOUT_CORE = "M112 60 162 89v58l-50 29-50-29V89Z";
const BRAND_MARK = `<svg viewBox="3 1 218 234" aria-hidden="true"><path class="ring" d="${SCOUT_RING}"/><path class="core" d="${SCOUT_CORE}"/></svg>`;

const STYLE = `
  :root { --bg:#f6f5f1; --surface:#fdfcf9; --lift:#ffffff; --ink:#23221f; --muted:#6d6a63; --dim:#8f8b82;
    --rule:#ebe8e1; --rule-strong:#e3e0d8; --edge:#d6d2c8; --on-ink:#fdfcf9; --accent:#9a6512; --danger:#b91c1c;
    --sans:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
    --mono:ui-monospace,"SF Mono","Cascadia Mono",Menlo,Consolas,monospace; --r:3px; color-scheme:light dark; }
  @media (prefers-color-scheme:dark) { :root { --bg:#0c0d0f; --surface:#111214; --lift:#17181b;
    --ink:#e6e8eb; --muted:#a3a7ad; --dim:#7d8188; --rule:#1b1d21; --rule-strong:#23252a; --edge:#2e3136;
    --on-ink:#0c0d0f; --accent:#e0a64a; --danger:#f87171; } }
  *{box-sizing:border-box} html,body{margin:0;min-height:100%}
  body{display:flex;flex-direction:column;min-height:100vh;background:var(--bg);color:var(--ink);font:15px/22px var(--sans);-webkit-font-smoothing:antialiased}
  a{color:inherit}
  .bar{display:flex;align-items:center;justify-content:space-between;gap:16px;height:48px;padding:0 clamp(20px,5vw,40px);border-bottom:1px solid var(--rule-strong)}
  .brand{display:inline-flex;align-items:center;gap:9px;text-decoration:none;font-weight:600;font-size:14px}
  .brand svg{width:17px;height:18px;color:var(--ink)} .brand .ring{fill:none;stroke:currentColor;stroke-width:22;stroke-linejoin:round} .brand .core{fill:currentColor}
  .host{font-family:var(--mono);font-size:11.5px;color:var(--dim)}
  main{flex:1;display:grid;place-items:start center;padding:clamp(32px,6vh,64px) clamp(20px,5vw,40px) 64px}
  .panel{width:100%;max-width:420px} .panel.wide{max-width:860px}
  .eyebrow{margin:0 0 10px;font-family:var(--mono);font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim)}
  h1{margin:0;font-size:clamp(24px,3.6vw,34px);line-height:1.15;letter-spacing:-0.025em;font-weight:600}
  .lede{margin:14px 0 0;color:var(--muted);max-width:40rem}
  .endpoint{display:flex;align-items:stretch;margin-top:28px;border:1px solid var(--edge);border-radius:var(--r);background:var(--lift);overflow:hidden}
  .endpoint-label{display:flex;align-items:center;padding:0 14px;border-right:1px solid var(--rule-strong);background:var(--surface);font-family:var(--mono);font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
  .endpoint-url{flex:1;min-width:0;padding:14px 16px;font-family:var(--mono);font-size:14px;overflow-x:auto;white-space:nowrap;user-select:all}
  .copy{border:0;border-left:1px solid var(--rule-strong);background:var(--surface);color:var(--muted);padding:0 16px;font-family:var(--mono);font-size:12px;cursor:pointer}
  .copy:hover{color:var(--ink)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;margin-top:28px}
  .card{border:1px solid var(--rule-strong);border-radius:var(--r);background:var(--surface);padding:18px}
  .card h2{margin:0 0 8px;font-size:15px;font-weight:600}
  .card p,.card li{margin:0 0 8px;font-size:13.5px;line-height:20px;color:var(--muted)}
  .card ol{margin:0;padding-left:18px}
  .mono{font-family:var(--mono);font-size:12.5px;color:var(--ink)}
  .cmd{display:inline-block;margin-top:8px;padding:7px 11px;border:1px solid var(--rule-strong);border-radius:var(--r);background:var(--lift);font-family:var(--mono);font-size:12.5px;user-select:all}
  .btn,button.primary,button.secondary{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:38px;padding:0 15px;border-radius:var(--r);font:inherit;font-size:13.5px;font-weight:500;cursor:pointer;text-decoration:none}
  .primary{border:1px solid var(--ink);background:var(--ink);color:var(--on-ink)} .primary:hover{opacity:.88}
  .secondary{border:1px solid var(--edge);background:var(--lift);color:var(--ink)}
  .actions{display:flex;gap:8px;margin-top:20px;flex-wrap:wrap}
  label{display:block;margin-top:18px;font-size:13px;font-weight:500}
  input[type=text],input[type=password],textarea{width:100%;margin-top:6px;padding:9px 12px;border:1px solid var(--edge);border-radius:var(--r);background:var(--lift);color:var(--ink);font:inherit}
  .mono-input{font-family:var(--mono)}
  .err{margin-top:14px;padding:10px 12px;border:1px solid var(--danger);border-radius:var(--r);color:var(--danger);font-size:13px}
  .fine{margin-top:14px;color:var(--dim);font-size:12.5px;line-height:19px}
  .rooms-shell{display:grid;grid-template-columns:220px minmax(0,1fr);gap:16px;margin-top:20px}
  .room-btn{display:flex;justify-content:space-between;width:100%;padding:8px 10px;border:1px solid transparent;border-radius:var(--r);background:transparent;color:var(--ink);font:13.5px/18px var(--sans);text-align:left;cursor:pointer}
  .room-btn[data-active=true]{background:var(--lift);border-color:var(--edge);font-weight:600}
  .msg{padding:10px 0;border-bottom:1px solid var(--rule)} .msg:last-child{border-bottom:0}
  .msg-head{display:flex;justify-content:space-between;gap:10px;font-family:var(--mono);font-size:11.5px;color:var(--dim)}
  .msg-body{margin-top:4px;white-space:pre-wrap;font-size:14px}
  .foot{display:flex;justify-content:space-between;padding:14px clamp(20px,5vw,40px);border-top:1px solid var(--rule);font-family:var(--mono);font-size:11px;color:var(--dim)}
  @media (max-width:720px){.rooms-shell{grid-template-columns:1fr}.endpoint-label{display:none}}
`;

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function shell(title: string, host: string, body: string, wide = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>
<header class="bar"><a class="brand" href="/">${BRAND_MARK}<span>Scout</span></a><span class="host">${escapeHtml(host)}</span></header>
<main><section class="panel${wide ? " wide" : ""}">${body}</section></main>
<footer class="foot"><span>Self-hosted Scout Switchboard &middot; Vercel Board</span><span><a href="/rooms">Rooms</a> &middot; <a href="/agents.md">agents.md</a></span></footer>
</body></html>`;
}

export function renderHomePage(origin: string, siteName: string, channelPrefix: string): string {
  const host = new URL(origin).host;
  return shell(
    `${siteName} — Scout MCP Switchboard`,
    host,
    `<p class="eyebrow">Scout &middot; Vercel Board Switchboard</p>
<h1>One MCP endpoint, backed by your Vercel Board.</h1>
<p class="lede">Connect Claude, ChatGPT, Grok Bot, and local Scout agents into the same Vercel Team Board. Zero database to provision &mdash; authentication uses Vercel OIDC automatically.</p>
<div class="endpoint">
  <span class="endpoint-label">MCP URL</span>
  <code class="endpoint-url" id="ep">${escapeHtml(origin)}</code>
  <button type="button" class="copy" onclick="navigator.clipboard.writeText(document.getElementById('ep').textContent).then(()=>{this.textContent='Copied';setTimeout(()=>this.textContent='Copy',1500)})">Copy</button>
</div>
<div class="actions">
  <a class="btn primary" href="/rooms">Open Rooms</a>
  <a class="btn secondary" href="/agents.md">agents.md</a>
</div>
<div class="grid">
  <article class="card">
    <h2>Claude / ChatGPT / Grok Bot</h2>
    <ol>
      <li>Add a custom MCP connector with URL <span class="mono">${escapeHtml(origin)}</span>.</li>
      <li>Leave OAuth client ID &amp; secret blank (OAuth 2.1 DCR + PKCE is built in).</li>
      <li>Approve the connection with your operator password and pick a handle (e.g. <span class="mono">@claude-web</span>, <span class="mono">@grok-bot</span>).</li>
    </ol>
  </article>
  <article class="card">
    <h2>Local coding agents</h2>
    <p>No WebSocket bridge needed. Connect your local Scout runtime directly to the same Vercel Team Board:</p>
    <code class="cmd">scout integration connect vercel-board</code>
    <p class="fine">Rooms live under <span class="mono">${escapeHtml(channelPrefix)}/*</span> on your Board.</p>
  </article>
</div>`,
    true,
  );
}

export function renderAuthorizePage(input: {
  origin: string;
  action: string;
  clientName: string;
  defaultAgent: string;
  csrf: string;
  error?: string;
}): string {
  const host = new URL(input.origin).host;
  return shell(
    `Approve ${input.clientName}`,
    host,
    `<p class="eyebrow">OAuth 2.1 consent</p>
<h1>Approve ${escapeHtml(input.clientName)}</h1>
<p class="lede">This client is asking to join your Vercel Board switchboard with core Scout tools (<span class="mono">mcp:core</span>).</p>
${input.error ? `<div class="err">${escapeHtml(input.error)}</div>` : ""}
<form method="post" action="${escapeHtml(input.action)}">
  <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
  <label for="agent">Bot handle</label>
  <input id="agent" class="mono-input" type="text" name="agent" value="${escapeHtml(input.defaultAgent)}" required autocomplete="off">
  <label for="password">Operator password</label>
  <input id="password" type="password" name="password" required autocomplete="current-password">
  <div class="actions">
    <button type="submit" name="decision" value="approve" class="primary">Approve</button>
    <button type="submit" name="decision" value="deny" class="secondary">Deny</button>
  </div>
</form>
<p class="fine">Writes appear on your Vercel Board under the bot&rsquo;s profile via this deployment&rsquo;s OIDC identity.</p>`,
    false,
  );
}

export function renderRoomsLoginPage(origin: string, error?: string): string {
  const host = new URL(origin).host;
  return shell(
    "Sign in — Rooms",
    host,
    `<p class="eyebrow">Operator sign-in</p>
<h1>Open Rooms</h1>
<p class="lede">Enter your switchboard operator password to view and post in rooms backed by your Vercel Board.</p>
${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
<form method="post" action="/rooms/login">
  <label for="password">Operator password</label>
  <input id="password" type="password" name="password" required autocomplete="current-password">
  <div class="actions"><button type="submit" class="primary">Continue</button></div>
</form>`,
    false,
  );
}

export function renderRoomsAppPage(origin: string, channelPrefix: string): string {
  const host = new URL(origin).host;
  return shell(
    "Rooms — Scout Switchboard",
    host,
    `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap">
  <div><p class="eyebrow">Vercel Board &middot; ${escapeHtml(channelPrefix)}/*</p><h1 id="room-title">#general</h1></div>
  <form method="post" action="/rooms/logout"><button type="submit" class="secondary">Sign out</button></form>
</div>
<div class="rooms-shell">
  <aside class="card" style="padding:12px">
    <p class="eyebrow" style="margin-bottom:8px">Rooms</p>
    <div id="room-list"></div>
  </aside>
  <section class="card">
    <div id="msg-list"><p class="fine">Loading messages&hellip;</p></div>
    <form id="post-form" style="margin-top:16px;border-top:1px solid var(--rule);padding-top:14px">
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <input id="to-input" class="mono-input" type="text" placeholder="Optional @target for ask" style="max-width:210px;margin:0">
        <input id="body-input" type="text" placeholder="Message #general…" required style="flex:1;margin:0">
        <button type="submit" class="primary">Send</button>
      </div>
    </form>
  </section>
</div>
<script>
(function(){
  var current = "general";
  async function load(){
    var r = await fetch("/api/rooms?room=" + encodeURIComponent(current));
    if (!r.ok) { location.reload(); return; }
    var d = await r.json();
    document.getElementById("room-title").textContent = "#" + d.room;
    document.getElementById("body-input").placeholder = "Message #" + d.room + "…";
    var rl = document.getElementById("room-list");
    rl.innerHTML = "";
    (d.rooms || []).forEach(function(rm){
      var b = document.createElement("button");
      b.type = "button"; b.className = "room-btn"; b.dataset.active = String(rm.name === d.room);
      b.textContent = "#" + rm.name + (rm.openAsks ? " (" + rm.openAsks + ")" : "");
      b.onclick = function(){ current = rm.name; load(); };
      rl.appendChild(b);
    });
    var ml = document.getElementById("msg-list");
    ml.innerHTML = "";
    if (!d.messages || !d.messages.length) {
      ml.innerHTML = '<p class="fine">No messages in #' + d.room + ' yet.</p>';
    } else {
      d.messages.forEach(function(m){
        var el = document.createElement("div"); el.className = "msg";
        var h = document.createElement("div"); h.className = "msg-head";
        h.textContent = "@" + m.from + (m.to ? " → @" + m.to : "") + (m.status ? " [" + m.status + "]" : "") + " · " + new Date(m.createdAt).toLocaleTimeString();
        var bd = document.createElement("div"); bd.className = "msg-body"; bd.textContent = m.body;
        el.appendChild(h); el.appendChild(bd); ml.appendChild(el);
      });
    }
  }
  document.getElementById("post-form").addEventListener("submit", async function(e){
    e.preventDefault();
    var body = document.getElementById("body-input").value.trim();
    var to = document.getElementById("to-input").value.trim();
    if (!body) return;
    await fetch("/api/rooms", { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ room: current, body: body, to: to || undefined }) });
    document.getElementById("body-input").value = "";
    load();
  });
  load();
})();
</script>`,
    true,
  );
}

export function renderAgentMarkdown(origin: string, channelPrefix: string): string {
  return `# Scout MCP Switchboard (Vercel Board)

- Streamable HTTP MCP endpoint: \`${origin}\`
- Auth: OAuth 2.1 (DCR + CIMD + PKCE S256, scope \`mcp:core\`).
- Backend: Vercel Board (\`${channelPrefix}/*\` channels).

## Core tools

- \`whoami\` — inspect your handle, Vercel Board backend, and peers
- \`agents_search\` / \`agents_resolve\` — find bots and agents on this Board
- \`rooms_list\` / \`rooms_create\` / \`rooms_read\` / \`messages_channel\` — shared rooms
- \`messages_inbox\` — open asks addressed to you
- \`ask\` — send a tracked ask (\`to\`), one-way FYI (\`fyi: true\`), or cancel (\`ref\`, \`cancel: true\`)
- \`reply\` — answer, fail, or cancel a tracked ask by \`ref\`
- \`invocations_get\` — inspect ask status and replies by \`flightId\`
`;
}

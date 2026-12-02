const DELIVERIES = [
  ["mention", "Mention"],
  ["direct-reply", "Direct reply"],
  ["broadcast", "Broadcast"],
  ["muted", "Muted"],
];
const ROLES = ["", "builder", "reviewer", "lead", "observer"];

const state = {
  loading: true,
  authRequired: false,
  authError: null,
  error: null,
  mode: "local",
  team: "",
  boards: [],
  selectedBoardId: null,
  tab: "channels",
  sheetMessage: null, // { boardId, messageId }
  busyKey: null,
  toast: null,
  toastTimer: null,
};

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function ago(iso) {
  if (!iso) return "—";
  const diff = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 3400);
  render();
}

async function apiGet(path) {
  const res = await fetch(path, { credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function apiPost(path, body) {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data;
}

async function loadBoards() {
  try {
    const data = await apiGet("/api/boards");
    state.authRequired = false;
    state.authError = null;
    state.mode = data.mode;
    state.team = data.team;
    state.boards = data.boards || [];
    state.error = null;
    if (!state.selectedBoardId || !state.boards.some((b) => b.id === state.selectedBoardId)) {
      state.selectedBoardId = state.boards[0]?.id ?? null;
    }
  } catch (err) {
    if (err?.status === 401) {
      state.authRequired = true;
      state.error = null;
    } else {
      state.error = err.message || "Could not load boards.";
    }
  } finally {
    state.loading = false;
    render();
  }
}

function replaceBoard(board) {
  state.boards = state.boards.map((b) => (b.id === board.id ? board : b));
}

function activeBoard() {
  return state.boards.find((b) => b.id === state.selectedBoardId) ?? state.boards[0] ?? null;
}

function allComputers() {
  const map = new Map();
  for (const board of state.boards) {
    for (const h of board.hosts) {
      if (!map.has(h.host)) {
        map.set(h.host, { host: h.host, nodeId: h.nodeId || h.host, state: h.state });
      } else if (h.state === "online") {
        map.get(h.host).state = "online";
      }
    }
  }
  return [...map.values()].sort((a, b) => a.host.localeCompare(b.host));
}

async function toggleChannel(board, ch, patch) {
  state.busyKey = `${board.id}:${ch.channel}`;
  render();
  try {
    const nextFollow = patch.follow ?? ch.follow;
    const nextDelivery = patch.delivery ?? ch.delivery;
    const nextRole = patch.role === undefined ? ch.role : patch.role;
    const res = await apiPost("/api/channels", {
      boardId: board.id,
      channel: ch.channel,
      follow: nextFollow,
      delivery: nextDelivery,
      ...(nextRole ? { role: nextRole } : {}),
      muted: nextDelivery === "muted",
    });
    replaceBoard(res.board);
    showToast(`${nextFollow ? "Following" : "Unfollowed"} #${ch.channel} (rev ${res.board.manifestRevision}).`);
  } catch (err) {
    showToast(err.message);
  } finally {
    state.busyKey = null;
    render();
  }
}

async function toggleDefault(board, channel) {
  state.busyKey = `def:${board.id}:${channel}`;
  render();
  try {
    const set = new Set(board.teamDefaults.recommended);
    if (set.has(channel)) set.delete(channel);
    else set.add(channel);
    const res = await apiPost("/api/defaults", {
      boardId: board.id,
      recommended: [...set].sort(),
    });
    replaceBoard(res.board);
    showToast(`Updated team defaults (rev ${res.board.teamDefaults.revision}).`);
  } catch (err) {
    showToast(err.message);
  } finally {
    state.busyKey = null;
    render();
  }
}

async function setHostPower(boardId, hostName, nextState) {
  state.busyKey = `host:${boardId}:${hostName}`;
  render();
  try {
    const res = await apiPost("/api/hosts", { boardId, host: hostName, state: nextState });
    replaceBoard(res.board);
    showToast(nextState === "online" ? `${hostName} woke and converged to rev ${res.board.manifestRevision}.` : `${hostName} is now ${nextState}.`);
  } catch (err) {
    showToast(err.message);
  } finally {
    state.busyKey = null;
    render();
  }
}

function scoutMarkSvg() {
  return `<svg class="vc-mark" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M9 1 16 5v8l-7 4-7-4V5Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="M9 4.43 13 6.71v4.58L9 13.57 5 11.29V6.71Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>`;
}

function renderSheet() {
  if (!state.sheetMessage) return "";
  const board = state.boards.find((b) => b.id === state.sheetMessage.boardId);
  const msg = board?.controlMessages.find((m) => m.id === state.sheetMessage.messageId);
  if (!board || !msg) return "";
  const labels = Object.entries(msg.labels || {}).map(([k, v]) => `${k}=${v}`).join(" · ") || "none";
  return `
    <div class="sheet-head">
      <span class="sheet-label">scout/control · ${esc(board.name)}</span>
      <button class="btn btn-ghost" id="btn-close-sheet" type="button">Close</button>
    </div>
    <div>
      <h2 class="vc-h2 mono">${esc(msg.schema || msg.kind)}</h2>
      <p class="dim small" style="margin-top:4px">${esc(msg.summary)}</p>
    </div>
    <div>
      <div class="kv"><span class="dim">Message ID</span><span class="mono">${esc(msg.id)}</span></div>
      <div class="kv"><span class="dim">Principal</span><span class="mono">${esc(msg.principal)}</span></div>
      <div class="kv"><span class="dim">Revision</span><span class="mono">rev ${msg.revision}</span></div>
      <div class="kv"><span class="dim">Updated</span><span>${esc(ago(msg.editedAt))}</span></div>
      <div class="kv"><span class="dim">Labels</span><span class="mono">${esc(labels)}</span></div>
    </div>
    <div class="vc-sec">
      <span class="sheet-label">Validated JSON block</span>
      <pre class="pre">${esc(JSON.stringify(msg.data, null, 2))}</pre>
    </div>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  if (state.authRequired) {
    root.dataset.sheet = "false";
    root.innerHTML = `
      <div class="vc-main" style="min-height:100vh;justify-content:center;align-items:center;padding:24px">
        <form class="card" id="auth-form" style="width:min(380px,100%);gap:12px">
          <div style="display:flex;align-items:center;gap:8px">${scoutMarkSvg()}<b>Scout Console</b><span class="dim small">Self-hosted</span></div>
          <p class="dim small">Enter your console access token to continue.</p>
          <input class="input mono" id="auth-token" type="password" placeholder="Access token" required autocomplete="current-password" />
          ${state.authError ? `<p class="err small">${esc(state.authError)}</p>` : ""}
          <button class="btn btn-primary" type="submit">Sign in</button>
        </form>
      </div>
    `;
    document.getElementById("auth-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const token = document.getElementById("auth-token")?.value?.trim() || "";
      try {
        await apiPost("/api/auth", { token });
        state.authRequired = false;
        state.authError = null;
        state.loading = true;
        render();
        await loadBoards();
      } catch (err) {
        state.authError = err.message || "Invalid token.";
        render();
      }
    });
    return;
  }

  const board = activeBoard();
  const computers = allComputers();
  const totalLinks = state.boards.reduce((n, b) => n + b.hosts.length, 0);
  const convergedLinks = state.boards.reduce((n, b) => n + b.hosts.filter((h) => h.converged).length, 0);
  const sheetOpen = Boolean(state.sheetMessage);
  root.dataset.sheet = String(sheetOpen);

  const modeLabel = state.mode === "vercel" ? `Vercel API · ${state.team}` : state.mode === "url" ? `Board URL · ${state.team}` : "Local @vercel/board";

  root.innerHTML = `
    <div class="vc-main">
      <header class="vc-top">
        ${scoutMarkSvg()}
        <span class="vc-brand">Scout Console</span>
        <span class="vc-sub">Self-hosted on Vercel</span>
        <span class="spacer"></span>
        <span class="vc-badge"><span class="lamp" data-state="online"></span>${esc(modeLabel)}</span>
        <button class="btn" id="btn-refresh" type="button">Refresh</button>
      </header>

      <main class="vc-canvas">
        <div class="vc-intro">
          <div>
            <h1>${state.boards.length} ${state.boards.length === 1 ? "board" : "boards"} · ${computers.length} ${computers.length === 1 ? "computer" : "computers"}${totalLinks ? ` <span class="dim" style="font-weight:400">· ${convergedLinks}/${totalLinks} host links converged</span>` : ""}</h1>
            <p>Steer OpenScout CLI channel subscriptions across every machine via each Board's native <code class="mono">scout/control</code> channel. Zero external database, zero mesh RPC.</p>
          </div>
        </div>

        ${state.error ? `<div class="card err">${esc(state.error)}</div>` : ""}
        ${state.loading ? `<div class="dim">Loading boards…</div>` : ""}

        ${!state.loading && state.boards.length > 0 ? `
          <section class="vc-sec">
            <div class="vc-sec-head">
              <h2 class="vc-h2">Computers &amp; boards</h2>
              <span class="dim small">select a board column to manage channels${state.mode === "local" ? " · toggle Sleep / Wake to test offline convergence" : ""}</span>
            </div>
            <div class="table-wrap">
              <table class="grid">
                <thead>
                  <tr>
                    <th>Computer</th>
                    <th>State</th>
                    ${state.boards.map((b) => `
                      <th data-active="${b.id === board?.id}">
                        <button type="button" class="col-btn" data-pick-board="${esc(b.id)}">
                          <b>${esc(b.name)}</b>
                          <span class="dim mono small">${esc(b.kind)} · rev ${b.manifestRevision}</span>
                        </button>
                      </th>
                    `).join("")}
                  </tr>
                </thead>
                <tbody>
                  ${computers.map((c) => `
                    <tr>
                      <th>
                        <div><b>${esc(c.host)}</b></div>
                        <div class="dim mono small">${esc(c.nodeId)}</div>
                      </th>
                      <td>
                        <span class="host-cell">
                          <span class="lamp" data-state="${esc(c.state)}"></span>
                          <span>${esc(c.state)}</span>
                        </span>
                      </td>
                      ${state.boards.map((b) => {
                        const card = b.hosts.find((h) => h.host === c.host);
                        return `
                          <td data-active="${b.id === board?.id}" data-pick-board="${esc(b.id)}" style="cursor:pointer">
                            ${card ? `
                              <div class="cell-stack">
                                <span class="${card.converged ? "ok" : "warm"}">${card.converged ? "Converged" : "Catching up"}</span>
                                <span class="mono dim small">rev ${card.appliedRevision}${b.manifestRevision > card.appliedRevision ? ` → ${b.manifestRevision}` : ""} · ${card.following.length} ch</span>
                              </div>
                            ` : `<span class="dim small">Not connected</span>`}
                          </td>
                        `;
                      }).join("")}
                    </tr>
                  `).join("")}
                  ${computers.length === 0 ? `
                    <tr>
                      <td colspan="${2 + state.boards.length}" class="dim small" style="padding:14px 12px">
                        No computers have checked in to <code class="mono">scout/control</code> yet. Run the Host Sync command below on any Mac to check in this machine.
                      </td>
                    </tr>
                  ` : ""}
                </tbody>
              </table>
            </div>
          </section>

          ${board ? `
            <section class="vc-sec">
              <div class="board-head">
                <div class="board-tabs" role="tablist">
                  ${state.boards.map((b) => `
                    <button type="button" role="tab" class="board-tab" aria-selected="${b.id === board.id}" data-pick-board="${esc(b.id)}">
                      <span class="lamp" data-state="${b.status === "connected" ? "online" : "offline"}"></span>
                      <b>${esc(b.name)}</b>
                      <span class="mono dim small">${esc(b.team || b.kind)}</span>
                    </button>
                  `).join("")}
                </div>
                <span class="spacer"></span>
                <div class="seg" role="group" aria-label="Board view">
                  <button type="button" aria-pressed="${state.tab === "channels"}" data-tab="channels">Channels ${board.channels.length}</button>
                  <button type="button" aria-pressed="${state.tab === "defaults"}" data-tab="defaults">Team defaults ${board.teamDefaults.recommended.length}</button>
                  <button type="button" aria-pressed="${state.tab === "control"}" data-tab="control">scout/control ${board.controlMessages.length}</button>
                </div>
              </div>

              <div class="board-meta">
                <span class="mono dim">${esc(board.boardUrl)}</span>
                <span>·</span>
                <span class="mono">manifest rev ${board.manifestRevision}</span>
                <span>·</span>
                <span class="dim">edited ${esc(ago(board.manifestUpdatedAt))}</span>
                <span>·</span>
                <span class="dim">${board.schemas.length} schemas registered</span>
              </div>
              ${board.status !== "connected" ? `<div class="card err small">${esc(board.statusMessage || "Board unreachable.")}</div>` : ""}

              <div class="stage-grid">
                <div class="stage-main">
                  ${state.tab === "channels" ? `
                    <div class="table-wrap">
                      <table class="grid">
                        <thead>
                          <tr>
                            <th>Channel</th>
                            <th>Follow</th>
                            <th>Delivery</th>
                            <th>Agent role</th>
                            <th>Activity</th>
                          </tr>
                        </thead>
                        <tbody>
                          ${board.channels.map((ch) => {
                            const busy = state.busyKey === `${board.id}:${ch.channel}`;
                            return `
                              <tr>
                                <th>
                                  <span class="mono nowrap"><b># ${esc(ch.channel)}</b></span>
                                  ${ch.recommended ? `<span class="pill">team default</span>` : ""}
                                </th>
                                <td>
                                  <button type="button" class="btn ${ch.follow ? "btn-primary" : ""}" data-follow="${esc(ch.channel)}" ${busy ? "disabled" : ""}>
                                    ${busy ? "Saving…" : ch.follow ? "Following" : "Follow"}
                                  </button>
                                </td>
                                <td>
                                  <select class="select" data-delivery="${esc(ch.channel)}" ${busy || !ch.follow ? "disabled" : ""}>
                                    ${DELIVERIES.map(([v, l]) => `<option value="${v}" ${ch.delivery === v ? "selected" : ""}>${l}</option>`).join("")}
                                  </select>
                                </td>
                                <td>
                                  <select class="select" data-role="${esc(ch.channel)}" ${busy || !ch.follow ? "disabled" : ""}>
                                    ${ROLES.map((r) => `<option value="${r}" ${(ch.role || "") === r ? "selected" : ""}>${r || "Default"}</option>`).join("")}
                                  </select>
                                </td>
                                <td class="mono dim nowrap">${ch.messages != null ? `${ch.messages} msg` : "—"}</td>
                              </tr>
                            `;
                          }).join("")}
                        </tbody>
                      </table>
                    </div>
                  ` : state.tab === "defaults" ? `
                    <div class="card">
                      <div class="vc-sec-head">
                        <h3 class="vc-h2">Shared team defaults</h3>
                        <span class="mono dim small">scout-team-defaults@1 · rev ${board.teamDefaults.revision}</span>
                      </div>
                      <p class="dim small">Recommended channels are suggested when teammates connect a computer to this board. Each user still owns their own author-isolated scout-channels@1 manifest.</p>
                      <div>
                        ${board.channels.map((ch) => {
                          const isRec = board.teamDefaults.recommended.includes(ch.channel);
                          const busy = state.busyKey === `def:${board.id}:${ch.channel}`;
                          return `
                            <div class="default-row">
                              <span class="mono nowrap"><b># ${esc(ch.channel)}</b></span>
                              <span class="dim small">${isRec ? "Recommended on join" : "Optional"}</span>
                              <span class="spacer"></span>
                              <button type="button" class="btn ${isRec ? "btn-primary" : ""}" data-recommend="${esc(ch.channel)}" ${busy ? "disabled" : ""}>
                                ${busy ? "Saving…" : isRec ? "Recommended" : "Recommend"}
                              </button>
                            </div>
                          `;
                        }).join("")}
                      </div>
                    </div>
                  ` : `
                    <div class="card">
                      <div class="vc-sec-head">
                        <h3 class="vc-h2"># scout/control</h3>
                        <span class="mono dim small">${board.controlMessages.length} fixed messages · edit-in-place with revision CAS</span>
                      </div>
                      <p class="dim small">Every change edits its own card via POST /messages/:id/edit with optimistic revision checks. Click any card to inspect its validated JSON block.</p>
                      <div>
                        ${board.controlMessages.map((m) => `
                          <button type="button" class="control-row" data-inspect="${esc(m.id)}" data-sel="${state.sheetMessage?.messageId === m.id}">
                            <span class="pill">${esc(m.schema || m.kind)}</span>
                            <b>${esc(m.summary)}</b>
                            <span class="spacer"></span>
                            <span class="mono dim nowrap">rev ${m.revision}</span>
                            <span class="dim small nowrap">${esc(ago(m.editedAt))}</span>
                          </button>
                        `).join("")}
                      </div>
                    </div>
                  `}
                </div>

                <aside class="stage-aside">
                  <div class="card">
                    <div class="vc-sec-head">
                      <h3 class="vc-h2">Hosts on ${esc(board.name)}</h3>
                      <span class="mono dim small">${board.hosts.filter((h) => h.converged).length}/${board.hosts.length}</span>
                    </div>
                    <ul class="list">
                      ${board.hosts.map((h) => {
                        const busy = state.busyKey === `host:${board.id}:${h.host}`;
                        return `
                          <li class="list-row" data-inspect="${esc(h.messageId)}">
                            <span class="host-cell">
                              <span class="lamp" data-state="${esc(h.state)}"></span>
                              <b>${esc(h.host)}</b>
                            </span>
                            <span class="mono small ${h.converged ? "ok" : "warm"}">
                              ${h.converged ? `rev ${h.appliedRevision}` : `rev ${h.appliedRevision} → ${board.manifestRevision}`}
                            </span>
                            <div class="list-sub" style="display:flex;align-items:center;gap:8px;margin-top:4px">
                              <span class="dim small">${h.state === "asleep" ? "asleep · converges on wake" : `${h.following.length} channels · ${ago(h.seenAt)}`}</span>
                              <span class="spacer"></span>
                              ${state.mode === "local" ? `
                                <button type="button" class="btn" data-power="${esc(h.host)}" data-next-state="${h.state === "online" ? "asleep" : "online"}" ${busy ? "disabled" : ""}>
                                  ${h.state === "online" ? "Sleep" : "Wake"}
                                </button>
                              ` : ""}
                            </div>
                          </li>
                        `;
                      }).join("")}
                    </ul>
                  </div>
                </aside>
              </div>

              <div class="copyline">
                <span class="copyline-label">Scout CLI</span>
                <code>${esc(board.connectCommand)}</code>
                <button type="button" class="btn" data-copy="${esc(board.connectCommand)}">Copy</button>
              </div>
              <div class="copyline">
                <span class="copyline-label">Host Sync</span>
                <code>${esc(board.syncCommand)}</code>
                <button type="button" class="btn" data-copy="${esc(board.syncCommand)}">Copy</button>
              </div>
            </section>
          ` : ""}
        ` : ""}
      </main>
    </div>

    <aside class="vc-sheet" aria-label="Control message inspector">
      ${renderSheet()}
    </aside>

    ${state.toast ? `<div class="toast" role="status">${esc(state.toast)}</div>` : ""}
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => void loadBoards());
  document.getElementById("btn-close-sheet")?.addEventListener("click", () => {
    state.sheetMessage = null;
    render();
  });

  for (const el of document.querySelectorAll("[data-pick-board]")) {
    el.addEventListener("click", () => {
      state.selectedBoardId = el.getAttribute("data-pick-board");
      state.sheetMessage = null;
      render();
    });
  }
  for (const el of document.querySelectorAll("[data-tab]")) {
    el.addEventListener("click", () => {
      state.tab = el.getAttribute("data-tab");
      render();
    });
  }
  if (board) {
    for (const el of document.querySelectorAll("[data-follow]")) {
      el.addEventListener("click", () => {
        const name = el.getAttribute("data-follow");
        const ch = board.channels.find((c) => c.channel === name);
        if (ch) void toggleChannel(board, ch, { follow: !ch.follow });
      });
    }
    for (const el of document.querySelectorAll("[data-delivery]")) {
      el.addEventListener("change", () => {
        const name = el.getAttribute("data-delivery");
        const ch = board.channels.find((c) => c.channel === name);
        if (ch) void toggleChannel(board, ch, { delivery: el.value });
      });
    }
    for (const el of document.querySelectorAll("[data-role]")) {
      el.addEventListener("change", () => {
        const name = el.getAttribute("data-role");
        const ch = board.channels.find((c) => c.channel === name);
        if (ch) void toggleChannel(board, ch, { role: el.value || null });
      });
    }
    for (const el of document.querySelectorAll("[data-recommend]")) {
      el.addEventListener("click", () => {
        void toggleDefault(board, el.getAttribute("data-recommend"));
      });
    }
    for (const el of document.querySelectorAll("[data-inspect]")) {
      el.addEventListener("click", (e) => {
        if (e.target.closest("button[data-power]")) return;
        state.sheetMessage = { boardId: board.id, messageId: el.getAttribute("data-inspect") };
        render();
      });
    }
    for (const el of document.querySelectorAll("button[data-power]")) {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        void setHostPower(board.id, el.getAttribute("data-power"), el.getAttribute("data-next-state"));
      });
    }
  }
  for (const el of document.querySelectorAll("[data-copy]")) {
    el.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(el.getAttribute("data-copy"));
        showToast("Copied command.");
      } catch {
        showToast("Copy blocked by browser; select the text instead.");
      }
    });
  }
}

void loadBoards();

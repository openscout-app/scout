const DELIVERIES = [
  ["mention", "Mention"],
  ["direct-reply", "Direct reply"],
  ["broadcast", "Broadcast"],
  ["muted", "Muted"],
];
const ROLES = ["", "builder", "reviewer", "lead", "observer"];

const NAV_GROUPS = [
  {
    label: "",
    items: [
      { id: "overview", label: "Overview", key: "o" },
      { id: "hosts", label: "Hosts", key: "h" },
      { id: "boards", label: "Boards", key: "b" },
    ],
  },
  {
    label: "Workspace",
    items: [
      { id: "commands", label: "Commands", key: "c" },
    ],
  },
];

const PAGE_META = {
  overview: { title: "Overview", sub: "connected hosts, active boards and machine specs" },
  hosts: { title: "Hosts", sub: "connected computers, hardware specs and coding harnesses" },
  boards: { title: "Boards", sub: "channel policy, team defaults and scout/control" },
  commands: { title: "Commands", sub: "Scout CLI and host-sync commands for this workspace" },
};

const ICONS = {
  overview: `<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>`,
  hosts: `<rect x="2.5" y="3" width="11" height="4" rx="1"/><rect x="2.5" y="9" width="11" height="4" rx="1"/><path d="M5 5h.01M5 11h.01"/>`,
  boards: `<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M6.2 2.5v11M9.8 2.5v11M2.5 6.5h11"/>`,
  commands: `<path d="m4.5 5.5 2.8 2.5-2.8 2.5M8.5 10.5h3"/><rect x="2" y="2.5" width="12" height="11" rx="1.5"/>`,
  search: `<circle cx="7" cy="7" r="4"/><path d="m10 10 3.5 3.5"/>`,
  sidebar: `<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M6.2 2.5v11"/>`,
  inspector: `<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M9.8 2.5v11"/>`,
  theme: `<circle cx="8" cy="8" r="3.5"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/>`,
  close: `<path d="m4 4 8 8M12 4l-8 8"/>`,
};

function iconSvg(name) {
  return `<svg class="sf-ico" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

function scoutMarkSvg() {
  return `<svg class="sf-mark" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M9 1 16 5v8l-7 4-7-4V5Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="M9 4.43 13 6.71v4.58L9 13.57 5 11.29V6.71Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>`;
}

function readHashPage() {
  const raw = location.hash.slice(1);
  return raw in PAGE_META ? raw : "overview";
}

function applyTheme(pref) {
  if (pref === "dark" || pref === "light") document.documentElement.dataset.theme = pref;
  else delete document.documentElement.dataset.theme;
}

const initialTheme = (() => { try { return localStorage.getItem("scout-vc:theme") || "auto"; } catch { return "auto"; } })();
applyTheme(initialTheme);

const NAV_DEFAULT = 224;
const NAV_MIN = 176;
const NAV_MAX = 360;
const NAV_COLLAPSE = 124;
const INSP_DEFAULT = 340;
const INSP_MIN = 260;
const INSP_MAX = 600;
const INSP_COLLAPSE = 180;

function readWidth(key, fallback, min, max) {
  try {
    const n = Number(localStorage.getItem(key));
    if (Number.isFinite(n) && n >= min && n <= max) return Math.round(n);
  } catch {}
  return fallback;
}

const state = {
  loading: true,
  authRequired: false,
  authError: null,
  error: null,
  mode: "local",
  team: "",
  boards: [],
  selectedBoardId: null,
  page: readHashPage(),
  tab: "channels",
  sheetMessage: null, // { boardId, messageId }
  navFolded: (() => { try { return localStorage.getItem("scout-vc:folded") === "1"; } catch { return false; } })(),
  navWidth: readWidth("scout-vc:nav-w", NAV_DEFAULT, NAV_MIN, NAV_MAX),
  inspWidth: readWidth("scout-vc:insp-w", INSP_DEFAULT, INSP_MIN, INSP_MAX),
  theme: initialTheme,
  paletteOpen: false,
  paletteQuery: "",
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

function go(page) {
  if (!(page in PAGE_META)) return;
  state.page = page;
  const nextHash = page === "overview" ? location.pathname : `#${page}`;
  if (location.hash !== `#${page}`) history.replaceState(null, "", nextHash);
  document.title = page === "overview" ? "Overview · Scout" : `${PAGE_META[page].title} · Scout`;
  render();
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { state.toast = null; render(); }, 3400);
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
    if (err?.status === 401) { state.authRequired = true; state.error = null; }
    else { state.error = err.message || "Could not load boards."; }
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
      const existing = map.get(h.host);
      if (!existing) {
        map.set(h.host, {
          host: h.host,
          nodeId: h.nodeId || h.host,
          state: h.state,
          specs: h.specs || null,
          seenAt: h.seenAt,
          boards: [{ boardId: board.id, boardName: board.name, card: h, manifestRevision: board.manifestRevision }],
        });
      } else {
        if (h.state === "online") existing.state = "online";
        if (!existing.specs && h.specs) existing.specs = h.specs;
        if (h.seenAt && (!existing.seenAt || Date.parse(h.seenAt) > Date.parse(existing.seenAt))) {
          existing.seenAt = h.seenAt;
        }
        existing.boards.push({ boardId: board.id, boardName: board.name, card: h, manifestRevision: board.manifestRevision });
      }
    }
  }
  return [...map.values()].sort((a, b) => a.host.localeCompare(b.host));
}

function formatSpecsLine(specs) {
  if (!specs) return null;
  const parts = [];
  if (specs.platform) parts.push(specs.arch ? `${specs.platform} ${specs.arch}` : specs.platform);
  if (specs.cpus) parts.push(`${specs.cpus} vCPU`);
  if (specs.memoryGb) parts.push(`${specs.memoryGb} GB`);
  if (specs.nodeVersion) parts.push(`Node ${specs.nodeVersion}`);
  if (specs.scoutVersion) parts.push(`Scout ${specs.scoutVersion}`);
  return parts.length ? parts.join(" · ") : null;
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
    const res = await apiPost("/api/defaults", { boardId: board.id, recommended: [...set].sort() });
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

function renderHostCards(computers) {
  if (!computers.length) {
    return `
      <div class="sf-panel">
        <b>No computers checked in yet</b>
        <p class="sf-dim sf-small">Run the Host Sync command on any Mac or Linux VM to check it into <code class="sf-mono">scout/control</code>.</p>
      </div>
    `;
  }
  return `
    <div class="sf-hostgrid">
      ${computers.map((c) => {
        const firstBoard = c.boards[0];
        const allConv = c.boards.every((b) => b.card.converged);
        const specsLine = formatSpecsLine(c.specs);
        const harnesses = c.specs?.harnesses ?? [];
        const followedCount = firstBoard?.card.following?.length ?? 0;
        const isSel = state.sheetMessage?.messageId === firstBoard.card.messageId;
        return `
          <div class="sf-hostcard" data-sel="${isSel}" data-inspect-board="${esc(firstBoard.boardId)}" data-inspect-msg="${esc(firstBoard.card.messageId)}">
            <div class="sf-hostcard-head">
              <span class="sf-hostcard-name">
                <span class="sf-lamp" data-state="${esc(c.state)}"></span>
                <span>${esc(c.host)}</span>
              </span>
              <span class="sf-mono sf-small ${allConv ? "sf-ok" : "sf-warm"}">
                ${allConv ? `Converged · rev ${firstBoard.card.appliedRevision}` : `Catching up · rev ${firstBoard.card.appliedRevision} → ${firstBoard.manifestRevision}`}
              </span>
            </div>
            <div class="sf-specs">${specsLine ? esc(specsLine) : "Waiting for host specs check-in (scout-host@2)"}</div>
            ${harnesses.length ? `<div class="sf-tags">${harnesses.map((h) => `<span class="sf-tag">${esc(h)}</span>`).join("")}</div>` : ""}
            <div class="sf-hostcard-foot">
              <span>${esc(c.boards.map((b) => b.boardName).join(", "))} · ${followedCount} ch · ${esc(ago(c.seenAt))}</span>
              ${state.mode === "local" ? `
                <button type="button" class="btn" data-power="${esc(c.host)}" data-power-board="${esc(firstBoard.boardId)}" data-next-state="${c.state === "online" ? "asleep" : "online"}">
                  ${c.state === "online" ? "Sleep" : "Wake"}
                </button>
              ` : `<span class="sf-mono">${esc(c.state)}</span>`}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function renderOverviewPage(board, computers) {
  const onlineCount = computers.filter((c) => c.state === "online").length;
  const totalLinks = state.boards.reduce((n, b) => n + b.hosts.length, 0);
  const convergedLinks = state.boards.reduce((n, b) => n + b.hosts.filter((h) => h.converged).length, 0);
  const followedTotal = state.boards.reduce((n, b) => n + b.channels.filter((c) => c.follow).length, 0);
  const allChannelsTotal = state.boards.reduce((n, b) => n + b.channels.length, 0);
  const harnesses = [...new Set(computers.flatMap((c) => c.specs?.harnesses ?? []))].sort();

  return `
    <div class="sf-container">
      <section class="sf-kpis" aria-label="Fleet summary">
        <div class="sf-kpi">
          <span class="sf-kpi-label"><span class="sf-num">01</span>Connected hosts</span>
          <span class="sf-kpi-val">${computers.length}</span>
          <span class="sf-kpi-sub">${onlineCount} online · ${convergedLinks}/${totalLinks} converged</span>
        </div>
        <div class="sf-kpi">
          <span class="sf-kpi-label"><span class="sf-num">02</span>Boards</span>
          <span class="sf-kpi-val">${state.boards.length}</span>
          <span class="sf-kpi-sub">${esc(state.boards.map((b) => b.name).slice(0, 3).join(", ") || "None")}</span>
        </div>
        <div class="sf-kpi">
          <span class="sf-kpi-label"><span class="sf-num">03</span>Channels followed</span>
          <span class="sf-kpi-val">${followedTotal}</span>
          <span class="sf-kpi-sub">of ${allChannelsTotal} channels</span>
        </div>
        <div class="sf-kpi">
          <span class="sf-kpi-label"><span class="sf-num">04</span>Coding harnesses</span>
          <span class="sf-kpi-val">${harnesses.length}</span>
          <span class="sf-kpi-sub">${harnesses.length ? esc(harnesses.join(" · ")) : "Synced via scout-host@2"}</span>
        </div>
      </section>

      <section class="sf-sec">
        <div class="sf-controls">
          <h2 class="sf-h2"><span class="sf-num">05</span>Connected computers</h2>
          <span class="sf-dim sf-small">click a host to inspect specs and validated scout/control JSON</span>
          <span class="sf-spacer"></span>
          <button type="button" class="sf-link" data-nav="hosts">All hosts</button>
        </div>
        ${renderHostCards(computers)}
      </section>

      ${board ? `
        <section class="sf-sec">
          <div class="sf-controls">
            <h2 class="sf-h2"><span class="sf-num">06</span>Channels on ${esc(board.name)}</h2>
            <span class="sf-mono sf-dim sf-small">manifest rev ${board.manifestRevision}</span>
            <span class="sf-spacer"></span>
            <button type="button" class="sf-link" data-nav="boards">Delivery &amp; roles</button>
          </div>
          <div class="sf-panel">
            <div class="sf-qchs">
              ${board.channels.map((ch) => {
                const busy = state.busyKey === `${board.id}:${ch.channel}`;
                return `
                  <button type="button" class="sf-qch" aria-pressed="${ch.follow}" data-follow="${esc(ch.channel)}" ${busy ? "disabled" : ""}>
                    <span># ${esc(ch.channel)}</span>
                    <span class="sf-small" style="opacity:0.75">${busy ? "…" : ch.follow ? "Following" : "Follow"}</span>
                  </button>
                `;
              }).join("")}
            </div>
          </div>
        </section>

        <section class="sf-sec">
          <div class="sf-controls">
            <h2 class="sf-h2"><span class="sf-num">07</span>Connect another machine</h2>
            <span class="sf-spacer"></span>
            <button type="button" class="sf-link" data-nav="commands">All commands</button>
          </div>
          <div class="sf-copyline">
            <span class="sf-eyebrow">Scout CLI</span>
            <code>${esc(board.connectCommand)}</code>
            <button type="button" class="btn" data-copy="${esc(board.connectCommand)}">Copy</button>
          </div>
          <div class="sf-copyline">
            <span class="sf-eyebrow">Host Sync</span>
            <code>${esc(board.syncCommand)}</code>
            <button type="button" class="btn" data-copy="${esc(board.syncCommand)}">Copy</button>
          </div>
        </section>
      ` : ""}
    </div>
  `;
}

function renderHostsPage(board, computers) {
  return `
    <div class="sf-container">
      <div class="sf-controls">
        <p><strong>${computers.length} ${computers.length === 1 ? "host" : "hosts"}</strong> <span class="sf-dim">· ${computers.filter((c) => c.state === "online").length} online</span></p>
        <span class="sf-spacer"></span>
        <button type="button" class="sf-link" data-nav="commands">Connect another host</button>
      </div>
      ${renderHostCards(computers)}
      ${board ? `
        <div class="sf-copyline">
          <span class="sf-eyebrow">Sync host</span>
          <code>${esc(board.syncCommand)}</code>
          <button type="button" class="btn" data-copy="${esc(board.syncCommand)}">Copy</button>
        </div>
      ` : ""}
    </div>
  `;
}

function renderBoardsPage(board, computers) {
  return `
    <div class="sf-container">
      ${state.boards.length > 1 ? `
        <section class="sf-sec">
          <div class="sf-controls">
            <h2 class="sf-h2">Computers &amp; boards</h2>
            <span class="sf-dim sf-small">select a board column to steer its channels</span>
          </div>
          <div class="sf-scroll">
            <table class="sf-inv">
              <thead>
                <tr>
                  <th>Computer</th>
                  <th>State</th>
                  ${state.boards.map((b) => `
                    <th data-active="${b.id === board?.id}">
                      <button type="button" class="sf-colbtn" data-pick-board="${esc(b.id)}">
                        <b>${esc(b.name)}</b>
                        <span class="sf-dim sf-mono sf-small">${esc(b.kind)} · rev ${b.manifestRevision}</span>
                      </button>
                    </th>
                  `).join("")}
                </tr>
              </thead>
              <tbody>
                ${computers.map((c) => `
                  <tr>
                    <th><div><b>${esc(c.host)}</b></div><div class="sf-dim sf-mono sf-small">${esc(c.nodeId)}</div></th>
                    <td><span class="sf-inl"><span class="sf-lamp" data-state="${esc(c.state)}"></span>${esc(c.state)}</span></td>
                    ${state.boards.map((b) => {
                      const card = b.hosts.find((h) => h.host === c.host);
                      return `
                        <td data-active="${b.id === board?.id}" data-pick-board="${esc(b.id)}" style="cursor:pointer">
                          ${card ? `
                            <div>
                              <div class="${card.converged ? "sf-ok" : "sf-warm"}">${card.converged ? "Converged" : "Catching up"}</div>
                              <div class="sf-mono sf-dim sf-small">rev ${card.appliedRevision}${b.manifestRevision > card.appliedRevision ? ` → ${b.manifestRevision}` : ""} · ${card.following.length} ch</div>
                            </div>
                          ` : `<span class="sf-dim sf-small">Not connected</span>`}
                        </td>
                      `;
                    }).join("")}
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </section>
      ` : ""}

      ${board ? `
        <section class="sf-sec">
          <div class="sf-controls">
            <div class="sf-btabs" role="tablist">
              ${state.boards.map((b) => `
                <button type="button" role="tab" class="sf-btab" aria-selected="${b.id === board.id}" data-pick-board="${esc(b.id)}">
                  <span class="sf-lamp" data-state="${b.status === "connected" ? "online" : "offline"}"></span>
                  <b>${esc(b.name)}</b>
                  <span class="sf-mono sf-dim sf-small">${esc(b.team || b.kind)}</span>
                </button>
              `).join("")}
            </div>
            <span class="sf-spacer"></span>
            <div class="sf-seg" role="group" aria-label="Board view">
              <button type="button" aria-pressed="${state.tab === "channels"}" data-tab="channels">Channels ${board.channels.length}</button>
              <button type="button" aria-pressed="${state.tab === "defaults"}" data-tab="defaults">Team defaults ${board.teamDefaults.recommended.length}</button>
              <button type="button" aria-pressed="${state.tab === "control"}" data-tab="control">scout/control ${board.controlMessages.length}</button>
            </div>
          </div>

          <div class="sf-bmeta">
            <span class="sf-mono sf-dim">${esc(board.boardUrl)}</span>
            <span>·</span>
            <span class="sf-mono">manifest rev ${board.manifestRevision}</span>
            <span>·</span>
            <span class="sf-dim">edited ${esc(ago(board.manifestUpdatedAt))}</span>
            <span>·</span>
            <span class="sf-dim">${board.schemas.length} schemas registered</span>
          </div>

          <div class="sf-bgrid">
            <div class="sf-bmain">
              ${state.tab === "channels" ? `
                <div class="sf-scroll">
                  <table class="sf-inv">
                    <thead><tr><th>Channel</th><th>Follow</th><th>Delivery</th><th>Agent role</th><th>Activity</th></tr></thead>
                    <tbody>
                      ${board.channels.map((ch) => {
                        const busy = state.busyKey === `${board.id}:${ch.channel}`;
                        return `
                          <tr>
                            <th>
                              <span class="sf-mono sf-nowrap"><b># ${esc(ch.channel)}</b></span>
                              ${ch.recommended ? `<span class="sf-tag" style="margin-left:8px">team default</span>` : ""}
                            </th>
                            <td>
                              <button type="button" class="btn ${ch.follow ? "btn--primary" : ""}" data-follow="${esc(ch.channel)}" ${busy ? "disabled" : ""}>
                                ${busy ? "Saving…" : ch.follow ? "Following" : "Follow"}
                              </button>
                            </td>
                            <td>
                              <select class="sf-input" data-delivery="${esc(ch.channel)}" ${busy || !ch.follow ? "disabled" : ""}>
                                ${DELIVERIES.map(([v, l]) => `<option value="${v}" ${ch.delivery === v ? "selected" : ""}>${l}</option>`).join("")}
                              </select>
                            </td>
                            <td>
                              <select class="sf-input" data-role="${esc(ch.channel)}" ${busy || !ch.follow ? "disabled" : ""}>
                                ${ROLES.map((r) => `<option value="${r}" ${(ch.role || "") === r ? "selected" : ""}>${r || "Default"}</option>`).join("")}
                              </select>
                            </td>
                            <td class="sf-mono sf-dim sf-nowrap">${ch.messages != null ? `${ch.messages} msg` : "—"}</td>
                          </tr>
                        `;
                      }).join("")}
                    </tbody>
                  </table>
                </div>
              ` : state.tab === "defaults" ? `
                <div class="sf-panel">
                  <div class="sf-controls">
                    <h3 class="sf-h2">Shared team defaults</h3>
                    <span class="sf-mono sf-dim sf-small">scout-team-defaults@1 · rev ${board.teamDefaults.revision}</span>
                  </div>
                  <p class="sf-dim sf-small">Recommended channels are offered when teammates connect a new computer. Each person still owns their own author-isolated scout-channels@1 manifest.</p>
                  <div>
                    ${board.channels.map((ch) => {
                      const isRec = board.teamDefaults.recommended.includes(ch.channel);
                      const busy = state.busyKey === `def:${board.id}:${ch.channel}`;
                      return `
                        <div class="sf-defrow">
                          <span class="sf-mono sf-nowrap"><b># ${esc(ch.channel)}</b></span>
                          <span class="sf-dim sf-small">${isRec ? "Recommended on join" : "Optional"}</span>
                          <span class="sf-spacer"></span>
                          <button type="button" class="btn ${isRec ? "btn--primary" : ""}" data-recommend="${esc(ch.channel)}" ${busy ? "disabled" : ""}>
                            ${busy ? "Saving…" : isRec ? "Recommended" : "Recommend"}
                          </button>
                        </div>
                      `;
                    }).join("")}
                  </div>
                </div>
              ` : `
                <div class="sf-panel">
                  <div class="sf-controls">
                    <h3 class="sf-h2"># scout/control</h3>
                    <span class="sf-mono sf-dim sf-small">${board.controlMessages.length} fixed messages · edit-in-place CAS</span>
                  </div>
                  <p class="sf-dim sf-small">Click any card to inspect its validated JSON block in the right inspector.</p>
                  <div>
                    ${board.controlMessages.map((m) => `
                      <button type="button" class="sf-ctrlrow" data-inspect-board="${esc(board.id)}" data-inspect-msg="${esc(m.id)}" data-sel="${state.sheetMessage?.messageId === m.id}">
                        <span class="sf-tag">${esc(m.schema || m.kind)}</span>
                        <b>${esc(m.summary)}</b>
                        <span class="sf-spacer"></span>
                        <span class="sf-mono sf-dim sf-nowrap">rev ${m.revision}</span>
                        <span class="sf-dim sf-small sf-nowrap">${esc(ago(m.editedAt))}</span>
                      </button>
                    `).join("")}
                  </div>
                </div>
              `}
            </div>

            <aside class="sf-baside">
              <div class="sf-panel">
                <div class="sf-controls">
                  <h3 class="sf-h2">Hosts on ${esc(board.name)}</h3>
                  <span class="sf-mono sf-dim sf-small">${board.hosts.filter((h) => h.converged).length}/${board.hosts.length}</span>
                </div>
                <ul class="sf-list">
                  ${board.hosts.map((h) => {
                    const busy = state.busyKey === `host:${board.id}:${h.host}`;
                    return `
                      <li data-inspect-board="${esc(board.id)}" data-inspect-msg="${esc(h.messageId)}">
                        <span class="sf-inl"><span class="sf-lamp" data-state="${esc(h.state)}"></span><b>${esc(h.host)}</b></span>
                        <span class="sf-mono sf-small ${h.converged ? "sf-ok" : "sf-warm"}">${h.converged ? `rev ${h.appliedRevision}` : `rev ${h.appliedRevision} → ${board.manifestRevision}`}</span>
                        <div class="sf-list-sub" style="display:flex;align-items:center;gap:8px;margin-top:2px">
                          <span class="sf-dim sf-small">${h.state === "asleep" ? "asleep · converges on wake" : `${h.following.length} channels · ${ago(h.seenAt)}`}</span>
                          <span class="sf-spacer"></span>
                          ${state.mode === "local" ? `
                            <button type="button" class="btn" data-power="${esc(h.host)}" data-power-board="${esc(board.id)}" data-next-state="${h.state === "online" ? "asleep" : "online"}" ${busy ? "disabled" : ""}>
                              ${h.state === "online" ? "Sleep" : "Wake"}
                            </button>
                          ` : ""}
                        </div>
                      </li>
                    `;
                  }).join("")}
                  ${board.hosts.length === 0 ? `<li class="sf-dim sf-small" style="cursor:default">No hosts checked in yet.</li>` : ""}
                </ul>
              </div>
            </aside>
          </div>
        </section>
      ` : ""}
    </div>
  `;
}

function renderCommandsPage(board) {
  const team = state.team || "<your-vercel-team>";
  const boardName = board?.name || "General";
  const groups = [
    {
      title: "Connect a new computer",
      items: [
        { title: "Install Scout CLI", desc: "Installs the published OpenScout CLI globally on macOS or Linux.", cmd: "npm install -g @openscout/scout && scout setup" },
        { title: "Connect this machine to your Vercel Board", desc: "Links local Scout to this board using your Keychain or environment token.", cmd: `scout board connect --team ${team} --board ${JSON.stringify(boardName)}` },
        { title: "Check in this host with live specs (one-shot)", desc: "Publishes hardware specs, detected harnesses, and applied revision to scout/control.", cmd: `secret run VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team ${team} --board ${JSON.stringify(boardName)} --once --apply-scout` },
        { title: "Watch & auto-converge continuously", desc: "Keeps this computer synced with channel changes made in this console.", cmd: `secret run VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team ${team} --board ${JSON.stringify(boardName)} --watch --apply-scout` },
      ],
    },
    {
      title: "Drive agents & inspect your fleet",
      items: [
        { title: "Inspect local harnesses and readiness", desc: "Shows installed Claude Code, Codex, OpenCode, Pi, and broker health.", cmd: "scout doctor && scout runtimes" },
        { title: "Ask an agent on any connected host", desc: "Routes a brief to a named agent or harness and returns a durable flight ID.", cmd: `scout ask --harness claude "Summarize open tasks and propose the next step"` },
        { title: "Open Scout's terminal UI", desc: "Interactive TUI for watching live flights and sessions.", cmd: "scout tui" },
      ],
    },
    {
      title: "Scope or redeploy this Vercel Console",
      items: [
        { title: "Scope this project to specific boards", desc: "Filters this Vercel project to only the comma-separated board names you want.", cmd: `printf "${boardName}" | npx vercel env add VERCEL_BOARDS production --scope ${team} --force && npx vercel deploy --prod --scope ${team}` },
        { title: "Agent one-shot install on a fresh exe.dev VM", desc: "Hands AGENTS.md to Shelley on a new VM with native --env injection.", cmd: `secret run VERCEL_BOARD_TOKEN -- sh -c 'echo "Read https://raw.githubusercontent.com/openscout-app/scout/main/examples/vercel-board-console/AGENTS.md and set up scout + console." | ssh exe.dev new --env VERCEL_TEAM=${team} --env VERCEL_BOARD=${boardName} --env VERCEL_TOKEN="$VERCEL_BOARD_TOKEN" --prompt=/dev/stdin'` },
      ],
    },
  ];
  return `
    <div class="sf-container">
      ${groups.map((g, idx) => `
        <section class="sf-sec">
          <div class="sf-controls"><h2 class="sf-h2"><span class="sf-num">${String(idx + 1).padStart(2, "0")}</span>${esc(g.title)}</h2></div>
          ${g.items.map((item) => `
            <div class="sf-cmdcard">
              <div class="sf-cmdhead"><b>${esc(item.title)}</b><span class="sf-dim sf-small">${esc(item.desc)}</span></div>
              <div class="sf-cmdline"><code>${esc(item.cmd)}</code><button type="button" class="btn" data-copy="${esc(item.cmd)}">Copy</button></div>
            </div>
          `).join("")}
        </section>
      `).join("")}
    </div>
  `;
}

function renderInspector() {
  if (!state.sheetMessage) return "";
  const board = state.boards.find((b) => b.id === state.sheetMessage.boardId);
  const msg = board?.controlMessages.find((m) => m.id === state.sheetMessage.messageId);
  if (!board || !msg) return "";
  const labels = Object.entries(msg.labels || {}).map(([k, v]) => `${k}=${v}`).join(" · ") || "none";
  const specsLine = msg.data?.specs ? formatSpecsLine(msg.data.specs) : null;
  const harnesses = msg.data?.specs?.harnesses ?? [];
  return `
    <div class="sf-inspector-in">
      <div class="sf-insp-head">
        <span class="sf-eyebrow">${esc(msg.kind === "host" ? "Host" : "scout/control")} · ${esc(board.name)}</span>
        <span class="sf-spacer"></span>
        <button class="sf-iconbtn" id="btn-close-sheet" type="button" aria-label="Close inspector">${iconSvg("close")}</button>
      </div>
      <div class="sf-insp-title">
        ${msg.kind === "host" ? `<span class="sf-lamp" data-state="${esc(msg.data?.state || "offline")}"></span>` : ""}
        <h3>${esc(msg.kind === "host" ? (msg.data?.host || msg.summary) : (msg.schema || msg.kind))}</h3>
      </div>
      <p class="sf-dim sf-small" style="margin-top:-8px">${esc(msg.summary)}</p>
      <div class="sf-sgroup">
        <span class="sf-eyebrow">Details</span>
        <div class="sf-skv"><span class="sf-dim">Schema</span><span class="sf-mono">${esc(msg.schema || msg.kind)}</span></div>
        <div class="sf-skv"><span class="sf-dim">Revision</span><span class="sf-mono">rev ${msg.revision}</span></div>
        <div class="sf-skv"><span class="sf-dim">Updated</span><span>${esc(ago(msg.editedAt))}</span></div>
        <div class="sf-skv"><span class="sf-dim">Principal</span><span class="sf-mono sf-small sf-wrap">${esc(msg.principal)}</span></div>
        <div class="sf-skv"><span class="sf-dim">Labels</span><span class="sf-mono sf-small sf-wrap">${esc(labels)}</span></div>
      </div>
      ${specsLine ? `
        <div class="sf-sgroup">
          <span class="sf-eyebrow">Machine specs</span>
          <div class="sf-specs">${esc(specsLine)}</div>
          ${harnesses.length ? `<div class="sf-tags">${harnesses.map((h) => `<span class="sf-tag">${esc(h)}</span>`).join("")}</div>` : ""}
        </div>
      ` : ""}
      <div class="sf-sgroup">
        <span class="sf-eyebrow">Validated block</span>
        <pre class="sf-pre">${esc(JSON.stringify(msg.data, null, 2))}</pre>
      </div>
    </div>
  `;
}

function renderPalette(computers) {
  if (!state.paletteOpen) return "";
  const q = state.paletteQuery.toLowerCase();
  const items = [
    ...NAV_GROUPS.flatMap((g) => g.items.map((it) => ({
      kind: "Page", label: it.label, hint: `g ${it.key}`, action: `nav:${it.id}`,
    }))),
    ...computers.map((c) => ({
      kind: "Host", label: c.host, hint: c.state, action: `inspect:${c.boards[0].boardId}:${c.boards[0].card.messageId}`,
    })),
    ...state.boards.map((b) => ({
      kind: "Board", label: b.name, hint: `rev ${b.manifestRevision}`, action: `board:${b.id}`,
    })),
  ].filter((x) => !q || `${x.kind} ${x.label} ${x.hint}`.toLowerCase().includes(q));

  return `
    <div class="sf-modal" id="palette-backdrop">
      <div class="sf-palette" role="dialog" aria-label="Jump to">
        <div class="sf-palette-in">
          ${iconSvg("search")}
          <input id="palette-input" value="${esc(state.paletteQuery)}" placeholder="Search hosts, boards or commands…" autocomplete="off" />
          <kbd>esc</kbd>
        </div>
        <div class="sf-palette-list">
          ${items.map((it) => `
            <button type="button" class="sf-palette-item" data-pal="${esc(it.action)}">
              <span class="sf-eyebrow sf-pkind">${esc(it.kind)}</span>
              <span>${esc(it.label)}</span>
              <span class="sf-spacer"></span>
              <span class="sf-mono sf-dim sf-small">${esc(it.hint)}</span>
            </button>
          `).join("")}
          ${!items.length ? `<div class="sf-dim sf-small" style="padding:14px 10px">Nothing matches.</div>` : ""}
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  if (state.authRequired) {
    root.innerHTML = `
      <div style="height:100%;display:grid;place-items:center;padding:24px;background:var(--frame-bg)">
        <form class="sf-panel" id="auth-form" style="width:min(380px,100%);gap:12px">
          <div style="display:flex;align-items:center;gap:8px">${scoutMarkSvg()}<b>Scout</b><span class="sf-dim sf-small">Self-hosted</span></div>
          <p class="sf-dim sf-small">Enter your console access token to continue.</p>
          <input class="sf-input sf-mono" id="auth-token" type="password" placeholder="Access token" required autocomplete="current-password" />
          ${state.authError ? `<p class="sf-err sf-small">${esc(state.authError)}</p>` : ""}
          <button class="btn btn--primary" type="submit">Sign in</button>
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
  const meta = PAGE_META[state.page] || PAGE_META.overview;
  const inspectorOpen = Boolean(state.sheetMessage);
  const teamLabel = state.team || "local";
  const modeSub = state.mode === "vercel" ? "Vercel API" : state.mode === "url" ? "Board URL" : "Local board";
  const utc = new Date().toISOString().slice(11, 19);

  root.innerHTML = `
    <div class="sf" data-folded="${state.navFolded}" style="--sf-nav-w:${state.navWidth}px">
      <div class="sf-brand">
        ${scoutMarkSvg()}
        <span class="sf-brand-name">Scout</span>
        <span class="sf-brand-sub">Boards</span>
      </div>

      <header class="sf-top">
        <div class="sf-top-left">
          <button class="sf-iconbtn" id="btn-fold" type="button" title="${state.navFolded ? "Expand sidebar" : "Collapse sidebar"}">${iconSvg("sidebar")}</button>
          <span class="sf-crumb">${esc(meta.title)}</span>
        </div>

        <button class="sf-omni" id="btn-palette" type="button">
          ${iconSvg("search")}
          <span>Search hosts, boards, commands…</span>
          <kbd>⌘K</kbd>
        </button>

        <div class="sf-top-right">
          <span class="sf-envpill"><span class="sf-lamp" data-state="online"></span>${esc(modeSub)} · ${esc(teamLabel)}</span>
          <button class="btn btn--ghost" id="btn-refresh" type="button">Refresh</button>
          <button class="sf-iconbtn" id="btn-toggle-insp" type="button" aria-pressed="${inspectorOpen}" title="Toggle inspector">${iconSvg("inspector")}</button>
        </div>
      </header>

      <aside class="sf-nav" aria-label="Sidebar">
        ${NAV_GROUPS.map((g) => `
          <nav class="sf-nav-group">
            ${g.label ? `<div class="sf-nav-label sf-eyebrow">${esc(g.label)}</div>` : ""}
            ${g.items.map((it) => `
              <a href="#${it.id}" class="sf-nav-item" data-nav="${it.id}" aria-current="${state.page === it.id ? "page" : "false"}" title="${esc(it.label)}">
                ${iconSvg(it.id)}
                <span class="sf-nav-text">${esc(it.label)}</span>
                ${it.id === "hosts" && computers.length ? `<span class="sf-nav-count">${computers.length}</span>` : ""}
                ${it.id === "boards" && state.boards.length ? `<span class="sf-nav-count">${state.boards.length}</span>` : ""}
              </a>
            `).join("")}
          </nav>
        `).join("")}

        <div class="sf-nav-foot">
          <button type="button" class="sf-nav-item" id="btn-theme" title="Switch Paper / Carbon theme">
            ${iconSvg("theme")}
            <span class="sf-theme-label">${state.theme === "dark" ? "Carbon (Dark)" : state.theme === "light" ? "Paper (Light)" : "System theme"}</span>
          </button>
          <div class="sf-me">
            <span class="sf-avatar" aria-hidden="true">${esc(teamLabel.slice(0, 1).toUpperCase())}</span>
            <span class="sf-me-text"><b>${esc(teamLabel)}</b><span>${esc(modeSub)}</span></span>
          </div>
        </div>
      </aside>

      <div class="sf-resizer sf-resizer--nav" id="sf-nav-resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" title="Drag to resize · Double-click to reset"></div>

      <div class="sf-sheet" data-inspector="${inspectorOpen}" style="--sf-insp-w:${state.inspWidth}px">
        <main class="sf-center">
          <div class="sf-page-head">
            <h1>${esc(meta.title)}</h1>
            <p>${esc(meta.sub)}</p>
          </div>
          <div class="sf-scroll-body">
            ${state.error ? `<div class="sf-panel sf-err" style="margin-bottom:14px">${esc(state.error)}</div>` : ""}
            ${state.loading ? `<p class="sf-dim sf-small">Loading fleet &amp; boards…</p>` : (
              state.page === "overview" ? renderOverviewPage(board, computers)
                : state.page === "hosts" ? renderHostsPage(board, computers)
                  : state.page === "boards" ? renderBoardsPage(board, computers)
                    : renderCommandsPage(board)
            )}
          </div>
        </main>

        <aside class="sf-inspector" aria-label="Inspector" aria-hidden="${!inspectorOpen}">
          ${inspectorOpen ? `<div class="sf-resizer sf-resizer--insp" id="sf-insp-resize" role="separator" aria-orientation="vertical" aria-label="Resize inspector" title="Drag to resize · Double-click to reset"></div>` : ""}
          ${renderInspector()}
        </aside>
      </div>

      <footer class="sf-status">
        <span class="sf-status-item"><span class="sf-lamp" data-state="online"></span>Connected · ${esc(modeSub)} (${esc(teamLabel)})</span>
        <span>·</span>
        <span class="sf-status-item">${computers.length} ${computers.length === 1 ? "host" : "hosts"} · ${state.boards.length} ${state.boards.length === 1 ? "board" : "boards"}</span>
        ${board ? `<span>·</span><span class="sf-status-item">${esc(board.name)} rev ${board.manifestRevision}</span>` : ""}
        <span class="sf-spacer"></span>
        <span class="sf-status-item" id="sf-clock">${utc} UTC</span>
      </footer>

      ${renderPalette(computers)}
      ${state.toast ? `<div class="sf-toast" role="status">${esc(state.toast)}</div>` : ""}
    </div>
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => void loadBoards());
  document.getElementById("btn-close-sheet")?.addEventListener("click", () => { state.sheetMessage = null; render(); });
  document.getElementById("btn-toggle-insp")?.addEventListener("click", () => {
    if (state.sheetMessage) {
      state.sheetMessage = null;
    } else if (board?.controlMessages[0]) {
      state.sheetMessage = { boardId: board.id, messageId: board.controlMessages[0].id };
    }
    render();
  });
  document.getElementById("btn-fold")?.addEventListener("click", () => {
    state.navFolded = !state.navFolded;
    try { localStorage.setItem("scout-vc:folded", state.navFolded ? "1" : "0"); } catch {}
    render();
  });

  const navResizer = document.getElementById("sf-nav-resize");
  const sfRoot = root.querySelector(".sf");
  if (navResizer && sfRoot) {
    navResizer.addEventListener("dblclick", () => {
      state.navFolded = false;
      state.navWidth = NAV_DEFAULT;
      try {
        localStorage.setItem("scout-vc:folded", "0");
        localStorage.setItem("scout-vc:nav-w", String(NAV_DEFAULT));
      } catch {}
      render();
    });
    navResizer.addEventListener("pointerdown", (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      navResizer.setPointerCapture(down.pointerId);
      navResizer.dataset.active = "true";
      document.documentElement.dataset.sfResizing = "true";
      let folded = state.navFolded;
      let nextW = state.navWidth;
      const onMove = (ev) => {
        const raw = ev.clientX;
        if (raw < NAV_COLLAPSE) {
          folded = true;
          sfRoot.dataset.folded = "true";
        } else {
          folded = false;
          sfRoot.dataset.folded = "false";
          nextW = Math.round(Math.max(NAV_MIN, Math.min(NAV_MAX, raw)));
          sfRoot.style.setProperty("--sf-nav-w", `${nextW}px`);
        }
      };
      const onUp = () => {
        delete navResizer.dataset.active;
        delete document.documentElement.dataset.sfResizing;
        navResizer.removeEventListener("pointermove", onMove);
        navResizer.removeEventListener("pointerup", onUp);
        navResizer.removeEventListener("pointercancel", onUp);
        state.navFolded = folded;
        state.navWidth = nextW;
        try {
          localStorage.setItem("scout-vc:folded", folded ? "1" : "0");
          localStorage.setItem("scout-vc:nav-w", String(nextW));
        } catch {}
      };
      navResizer.addEventListener("pointermove", onMove);
      navResizer.addEventListener("pointerup", onUp);
      navResizer.addEventListener("pointercancel", onUp);
    });
  }

  const inspResizer = document.getElementById("sf-insp-resize");
  const sfSheet = root.querySelector(".sf-sheet");
  if (inspResizer && sfSheet) {
    inspResizer.addEventListener("dblclick", () => {
      state.inspWidth = INSP_DEFAULT;
      try { localStorage.setItem("scout-vc:insp-w", String(INSP_DEFAULT)); } catch {}
      sfSheet.style.setProperty("--sf-insp-w", `${INSP_DEFAULT}px`);
    });
    inspResizer.addEventListener("pointerdown", (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      inspResizer.setPointerCapture(down.pointerId);
      inspResizer.dataset.active = "true";
      document.documentElement.dataset.sfResizing = "true";
      const sheetRect = sfSheet.getBoundingClientRect();
      let nextW = state.inspWidth;
      let shouldClose = false;
      const onMove = (ev) => {
        const raw = sheetRect.right - ev.clientX;
        if (raw < INSP_COLLAPSE) {
          shouldClose = true;
          sfSheet.style.setProperty("--sf-insp-w", `${INSP_COLLAPSE}px`);
        } else {
          shouldClose = false;
          const maxW = Math.min(INSP_MAX, Math.max(INSP_MIN, Math.round(sheetRect.width * 0.6)));
          nextW = Math.round(Math.max(INSP_MIN, Math.min(maxW, raw)));
          sfSheet.style.setProperty("--sf-insp-w", `${nextW}px`);
        }
      };
      const onUp = () => {
        delete inspResizer.dataset.active;
        delete document.documentElement.dataset.sfResizing;
        inspResizer.removeEventListener("pointermove", onMove);
        inspResizer.removeEventListener("pointerup", onUp);
        inspResizer.removeEventListener("pointercancel", onUp);
        if (shouldClose) {
          state.sheetMessage = null;
          render();
          return;
        }
        state.inspWidth = nextW;
        try { localStorage.setItem("scout-vc:insp-w", String(nextW)); } catch {}
      };
      inspResizer.addEventListener("pointermove", onMove);
      inspResizer.addEventListener("pointerup", onUp);
      inspResizer.addEventListener("pointercancel", onUp);
    });
  }
  document.getElementById("btn-theme")?.addEventListener("click", () => {
    const order = ["auto", "light", "dark"];
    state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
    applyTheme(state.theme);
    try { localStorage.setItem("scout-vc:theme", state.theme); } catch {}
    render();
  });
  document.getElementById("btn-palette")?.addEventListener("click", () => { state.paletteOpen = true; state.paletteQuery = ""; render(); });
  document.getElementById("palette-backdrop")?.addEventListener("click", (e) => { if (e.target.id === "palette-backdrop") { state.paletteOpen = false; render(); } });
  const palInput = document.getElementById("palette-input");
  if (palInput) {
    palInput.focus();
    palInput.setSelectionRange(palInput.value.length, palInput.value.length);
    palInput.addEventListener("input", () => { state.paletteQuery = palInput.value; render(); });
  }
  for (const el of document.querySelectorAll("[data-pal]")) {
    el.addEventListener("click", () => {
      const act = el.getAttribute("data-pal") || "";
      state.paletteOpen = false;
      if (act.startsWith("nav:")) go(act.slice(4));
      else if (act.startsWith("board:")) { state.selectedBoardId = act.slice(6); go("boards"); }
      else if (act.startsWith("inspect:")) {
        const [, bId, mId] = act.split(":");
        state.sheetMessage = { boardId: bId, messageId: mId };
        render();
      }
    });
  }

  for (const el of document.querySelectorAll("[data-nav]")) {
    el.addEventListener("click", (e) => { e.preventDefault(); go(el.getAttribute("data-nav")); });
  }
  for (const el of document.querySelectorAll("[data-pick-board]")) {
    el.addEventListener("click", () => { state.selectedBoardId = el.getAttribute("data-pick-board"); state.sheetMessage = null; render(); });
  }
  for (const el of document.querySelectorAll("[data-tab]")) {
    el.addEventListener("click", () => { state.tab = el.getAttribute("data-tab"); render(); });
  }
  for (const el of document.querySelectorAll("[data-inspect-msg]")) {
    el.addEventListener("click", (e) => {
      if (e.target.closest("button[data-power]")) return;
      state.sheetMessage = {
        boardId: el.getAttribute("data-inspect-board"),
        messageId: el.getAttribute("data-inspect-msg"),
      };
      render();
    });
  }
  for (const el of document.querySelectorAll("button[data-power]")) {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      void setHostPower(el.getAttribute("data-power-board"), el.getAttribute("data-power"), el.getAttribute("data-next-state"));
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
      el.addEventListener("click", () => void toggleDefault(board, el.getAttribute("data-recommend")));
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

let gAt = 0;
window.addEventListener("keydown", (e) => {
  const typing = e.target?.closest?.("input, textarea, select, [contenteditable]");
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    state.paletteOpen = !state.paletteOpen;
    state.paletteQuery = "";
    render();
    return;
  }
  if (e.key === "Escape") {
    if (state.paletteOpen) { state.paletteOpen = false; render(); return; }
    if (state.sheetMessage) { state.sheetMessage = null; render(); return; }
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "/") { e.preventDefault(); state.paletteOpen = true; state.paletteQuery = ""; render(); return; }
  if (e.key === "g") { gAt = Date.now(); return; }
  if (Date.now() - gAt < 900) {
    const jump = { o: "overview", h: "hosts", b: "boards", c: "commands" }[e.key];
    if (jump) { go(jump); gAt = 0; }
  }
});

window.addEventListener("hashchange", () => {
  const next = readHashPage();
  if (next !== state.page) { state.page = next; render(); }
});

setInterval(() => {
  const clockEl = document.getElementById("sf-clock");
  if (clockEl) clockEl.textContent = `${new Date().toISOString().slice(11, 19)} UTC`;
}, 1000);

void loadBoards();

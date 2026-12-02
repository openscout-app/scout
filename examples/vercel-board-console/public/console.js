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
  page: "home", // "home" | "boards" | "commands"
  tab: "channels", // "channels" | "defaults" | "control"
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
      const existing = map.get(h.host);
      if (!existing) {
        map.set(h.host, {
          host: h.host,
          nodeId: h.nodeId || h.host,
          state: h.state,
          specs: h.specs || null,
          seenAt: h.seenAt,
          agentCount: h.agentCount ?? h.specs?.harnesses?.length ?? 0,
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
  const specsLine = msg.data?.specs ? formatSpecsLine(msg.data.specs) : null;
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
      ${specsLine ? `<div class="kv"><span class="dim">Specs</span><span class="mono small">${esc(specsLine)}</span></div>` : ""}
      <div class="kv"><span class="dim">Labels</span><span class="mono">${esc(labels)}</span></div>
    </div>
    <div class="vc-sec">
      <span class="sheet-label">Validated JSON block</span>
      <pre class="pre">${esc(JSON.stringify(msg.data, null, 2))}</pre>
    </div>
  `;
}

function renderHomePage(board, computers) {
  const onlineCount = computers.filter((c) => c.state === "online").length;
  const totalLinks = state.boards.reduce((n, b) => n + b.hosts.length, 0);
  const convergedLinks = state.boards.reduce((n, b) => n + b.hosts.filter((h) => h.converged).length, 0);
  const followedTotal = state.boards.reduce((n, b) => n + b.channels.filter((c) => c.follow).length, 0);
  const allChannelsTotal = state.boards.reduce((n, b) => n + b.channels.length, 0);
  const harnesses = [...new Set(computers.flatMap((c) => c.specs?.harnesses ?? []))].sort();

  return `
    <section class="kpi-grid" aria-label="Fleet summary">
      <div class="kpi-card">
        <span class="kpi-label"><span class="kpi-num">01</span>Connected hosts</span>
        <span class="kpi-val">${computers.length}</span>
        <span class="kpi-sub">${onlineCount} online · ${convergedLinks}/${totalLinks || 0} converged</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label"><span class="kpi-num">02</span>Boards</span>
        <span class="kpi-val">${state.boards.length}</span>
        <span class="kpi-sub">${esc(state.boards.map((b) => b.name).slice(0, 3).join(", ") || "None")}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label"><span class="kpi-num">03</span>Channels followed</span>
        <span class="kpi-val">${followedTotal}</span>
        <span class="kpi-sub">of ${allChannelsTotal} channels across boards</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label"><span class="kpi-num">04</span>Coding harnesses</span>
        <span class="kpi-val">${harnesses.length}</span>
        <span class="kpi-sub">${harnesses.length ? esc(harnesses.join(" · ")) : "Reported on next host sync"}</span>
      </div>
    </section>

    <section class="vc-sec">
      <div class="vc-sec-head">
        <h2 class="vc-h2">Connected computers</h2>
        <span class="dim small">live hardware specs &amp; convergence from scout/control</span>
        <span class="spacer"></span>
        <button type="button" class="link-btn" data-nav="commands">Add another computer →</button>
      </div>

      ${computers.length > 0 ? `
        <div class="host-grid">
          ${computers.map((c) => {
            const firstBoard = c.boards[0];
            const allConv = c.boards.every((b) => b.card.converged);
            const specsLine = formatSpecsLine(c.specs);
            const harnessesList = c.specs?.harnesses ?? [];
            const followedCount = firstBoard?.card.following?.length ?? 0;
            return `
              <div class="host-card" data-inspect-board="${esc(firstBoard.boardId)}" data-inspect-msg="${esc(firstBoard.card.messageId)}">
                <div class="host-card-head">
                  <span class="host-card-title">
                    <span class="lamp" data-state="${esc(c.state)}"></span>
                    <span>${esc(c.host)}</span>
                  </span>
                  <span class="mono small ${allConv ? "ok" : "warm"}">
                    ${allConv ? `Converged · rev ${firstBoard.card.appliedRevision}` : `Catching up · rev ${firstBoard.card.appliedRevision} → ${firstBoard.manifestRevision}`}
                  </span>
                </div>

                ${specsLine ? `<div class="host-specs">${esc(specsLine)}</div>` : `<div class="host-specs dim">Waiting for host specs check-in (scout-host@2)</div>`}

                ${harnessesList.length ? `
                  <div class="tag-row">
                    ${harnessesList.map((h) => `<span class="tag">${esc(h)}</span>`).join("")}
                  </div>
                ` : ""}

                <div class="host-card-foot">
                  <span>${esc(c.boards.map((b) => b.boardName).join(", "))} · ${followedCount} ch · ${esc(ago(c.seenAt))}</span>
                  ${state.mode === "local" ? `
                    <button type="button" class="btn" data-power="${esc(c.host)}" data-power-board="${esc(firstBoard.boardId)}" data-next-state="${c.state === "online" ? "asleep" : "online"}">
                      ${c.state === "online" ? "Sleep" : "Wake"}
                    </button>
                  ` : `<span class="mono">${esc(c.state)}</span>`}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      ` : `
        <div class="card">
          <b>No computers checked in yet</b>
          <p class="dim small">Run the Host Sync command on any Mac or Linux VM to check it in to <code class="mono">scout/control</code>.</p>
        </div>
      `}
    </section>

    ${board ? `
      <section class="vc-sec">
        <div class="vc-sec-head">
          <h2 class="vc-h2">Channels on ${esc(board.name)}</h2>
          <span class="mono dim small">manifest rev ${board.manifestRevision} · click to follow or unfollow</span>
          <span class="spacer"></span>
          <button type="button" class="link-btn" data-nav="boards">Delivery &amp; roles →</button>
        </div>
        <div class="card">
          <div class="quick-channels">
            ${board.channels.map((ch) => {
              const busy = state.busyKey === `${board.id}:${ch.channel}`;
              return `
                <button type="button" class="qch-btn" aria-pressed="${ch.follow}" data-follow="${esc(ch.channel)}" ${busy ? "disabled" : ""}>
                  <span># ${esc(ch.channel)}</span>
                  <span class="small" style="opacity:0.75">${busy ? "…" : ch.follow ? "Following" : "Follow"}</span>
                </button>
              `;
            }).join("")}
          </div>
        </div>
      </section>

      <section class="vc-sec">
        <div class="vc-sec-head">
          <h2 class="vc-h2">Quick start commands</h2>
          <span class="spacer"></span>
          <button type="button" class="link-btn" data-nav="commands">All commands →</button>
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
  `;
}

function renderBoardsPage(board, computers) {
  return `
    ${state.boards.length > 1 ? `
      <section class="vc-sec">
        <div class="vc-sec-head">
          <h2 class="vc-h2">Computers &amp; boards</h2>
          <span class="dim small">select a board column to manage channels</span>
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
            </tbody>
          </table>
        </div>
      </section>
    ` : ""}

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
                    <button type="button" class="control-row" data-inspect-board="${esc(board.id)}" data-inspect-msg="${esc(m.id)}" data-sel="${state.sheetMessage?.messageId === m.id}">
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
                    <li class="list-row" data-inspect-board="${esc(board.id)}" data-inspect-msg="${esc(h.messageId)}">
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
                          <button type="button" class="btn" data-power="${esc(h.host)}" data-power-board="${esc(board.id)}" data-next-state="${h.state === "online" ? "asleep" : "online"}" ${busy ? "disabled" : ""}>
                            ${h.state === "online" ? "Sleep" : "Wake"}
                          </button>
                        ` : ""}
                      </div>
                    </li>
                  `;
                }).join("")}
                ${board.hosts.length === 0 ? `<li class="dim small" style="padding:6px 2px">No hosts checked in to this board yet.</li>` : ""}
              </ul>
            </div>
          </aside>
        </div>
      </section>
    ` : ""}
  `;
}

function renderCommandsPage(board) {
  const team = state.team || "<your-vercel-team>";
  const boardName = board?.name || "General";
  const groups = [
    {
      title: "Connect a new computer",
      items: [
        {
          title: "Install Scout CLI",
          desc: "Installs the published OpenScout CLI globally on macOS or Linux.",
          cmd: "npm install -g @openscout/scout && scout setup",
        },
        {
          title: "Connect this machine to your Vercel Board",
          desc: "Links local Scout to this board using your Keychain or environment token.",
          cmd: `scout board connect --team ${team} --board ${JSON.stringify(boardName)}`,
        },
        {
          title: "Check in this host with live specs (one-shot)",
          desc: "Publishes your machine specs, detected harnesses, and applied revision to scout/control.",
          cmd: `secret run VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team ${team} --board ${JSON.stringify(boardName)} --once --apply-scout`,
        },
        {
          title: "Watch & auto-converge continuously",
          desc: "Keeps this computer synced with channel changes made in this console.",
          cmd: `secret run VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team ${team} --board ${JSON.stringify(boardName)} --watch --apply-scout`,
        },
      ],
    },
    {
      title: "Drive agents & inspect your fleet",
      items: [
        {
          title: "Inspect local harnesses and readiness",
          desc: "Shows installed Claude Code, Codex, OpenCode, Pi, and broker health.",
          cmd: "scout doctor && scout runtimes",
        },
        {
          title: "Ask an agent on any connected host",
          desc: "Routes a brief to a named agent or harness and returns a durable flight ID.",
          cmd: "scout ask --harness claude \"Summarize open tasks and propose the next step\"",
        },
        {
          title: "Open Scout's terminal UI",
          desc: "Interactive TUI for watching live flights and sessions.",
          cmd: "scout tui",
        },
      ],
    },
    {
      title: "Scope or redeploy this Vercel Console",
      items: [
        {
          title: "Scope this project to specific boards",
          desc: "Filters the console to only the comma-separated board names you want here.",
          cmd: `printf "${boardName}" | npx vercel env add VERCEL_BOARDS production --scope ${team} --force && npx vercel deploy --prod --scope ${team}`,
        },
        {
          title: "Agent one-shot install on a fresh exe.dev VM",
          desc: "Hands AGENTS.md directly to Shelley on a new VM with native --env injection.",
          cmd: `secret run VERCEL_BOARD_TOKEN -- sh -c 'echo "Read https://raw.githubusercontent.com/openscout-app/scout/main/examples/vercel-board-console/AGENTS.md and set up scout + console." | ssh exe.dev new --env VERCEL_TEAM=${team} --env VERCEL_BOARD=${boardName} --env VERCEL_TOKEN="$VERCEL_BOARD_TOKEN" --prompt=/dev/stdin'`,
        },
      ],
    },
  ];

  return groups.map((g) => `
    <section class="vc-sec">
      <div class="vc-sec-head">
        <h2 class="vc-h2">${esc(g.title)}</h2>
      </div>
      <div class="cmd-group">
        ${g.items.map((item) => `
          <div class="cmd-card">
            <div class="cmd-card-head">
              <b>${esc(item.title)}</b>
              <span class="dim small">${esc(item.desc)}</span>
            </div>
            <div class="cmd-line">
              <code>${esc(item.cmd)}</code>
              <button type="button" class="btn" data-copy="${esc(item.cmd)}">Copy</button>
            </div>
          </div>
        `).join("")}
      </div>
    </section>
  `).join("");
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
  const sheetOpen = Boolean(state.sheetMessage);
  root.dataset.sheet = String(sheetOpen);

  const modeLabel = state.mode === "vercel" ? `Vercel API · ${state.team}` : state.mode === "url" ? `Board URL · ${state.team}` : "Local @vercel/board";

  root.innerHTML = `
    <div class="vc-main">
      <header class="vc-top">
        <span class="vc-brand-wrap">
          ${scoutMarkSvg()}
          <span class="vc-brand">Scout Console</span>
        </span>
        <nav class="vc-nav" aria-label="Console views">
          <button type="button" data-nav="home" aria-current="${state.page === "home" ? "page" : "false"}">Home</button>
          <button type="button" data-nav="boards" aria-current="${state.page === "boards" ? "page" : "false"}">Boards</button>
          <button type="button" data-nav="commands" aria-current="${state.page === "commands" ? "page" : "false"}">Commands</button>
        </nav>
        <span class="spacer"></span>
        <span class="vc-badge"><span class="lamp" data-state="online"></span>${esc(modeLabel)}</span>
        <button class="btn" id="btn-refresh" type="button">Refresh</button>
      </header>

      <main class="vc-canvas">
        ${state.error ? `<div class="card err">${esc(state.error)}</div>` : ""}
        ${state.loading ? `<div class="dim">Loading fleet &amp; boards…</div>` : ""}

        ${!state.loading ? (
          state.page === "home" ? renderHomePage(board, computers)
            : state.page === "boards" ? renderBoardsPage(board, computers)
              : renderCommandsPage(board)
        ) : ""}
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

  for (const el of document.querySelectorAll("[data-nav]")) {
    el.addEventListener("click", () => {
      state.page = el.getAttribute("data-nav");
      render();
    });
  }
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
      void setHostPower(
        el.getAttribute("data-power-board"),
        el.getAttribute("data-power"),
        el.getAttribute("data-next-state"),
      );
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

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";

type RadarSession = {
  id?: string;
  ref?: string;
  sessionId?: string;
  nativeSessionId?: string;
  linkedAgentId?: string;
  agentId?: string;
  harness?: string;
  host?: string;
  nodeId?: string;
  machine?: string;
  state?: string;
  activity?: string;
  status?: string;
  repo?: string;
  project?: string;
  branch?: string;
  headline?: string;
  summary?: string;
  goal?: string;
  latestIntent?: string;
  blockers?: string[];
  changedFiles?: string[];
  touchedFiles?: string[];
  updatedAt?: number;
  lastActivityAt?: number;
};

type MeshMachine = {
  id?: string;
  nodeId?: string;
  name?: string;
  hostName?: string;
  reachable?: boolean;
  online?: boolean;
  local?: boolean;
  isLocal?: boolean;
  status?: string;
  reason?: string;
  activeCount?: number;
  projects?: Array<string | { name?: string; path?: string }>;
};

type SessionBrief = {
  ref?: string;
  harness?: string;
  nodeId?: string;
  state?: string;
  activity?: string;
  repo?: string;
  branch?: string;
  goal?: string;
  latestIntent?: string;
  blockers?: string[];
  touchedFiles?: string[];
  recentActions?: Array<string | { summary?: string; kind?: string; tool?: string; ts?: number }>;
};

const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();
const app = new App({ name: "Scout Radar & Mesh", version: "0.4.0" }, {});

let mode: "local" | "fleet" | "hosts" | "brief" = "local";
let rawData: Record<string, any> = {};
let expandedRef: string | null = null;
let peekCache = new Map<string, SessionBrief>();
let peekLoadingRef: string | null = null;
let loading = false;
let notice: string | null = null;
let nudgeDraft = "";

function esc(text: string): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function relAge(ts?: number): string {
  if (!ts) return "—";
  const ms = ts > 1e12 ? ts : ts * 1000;
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400 * 3) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function basename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function sessionRef(s: RadarSession): string {
  return s.ref || s.id || s.sessionId || s.linkedAgentId || s.nativeSessionId || "session";
}

function sessionState(s: RadarSession): string {
  return String(s.state || s.activity || s.status || "idle").toLowerCase();
}

function toneForState(state: string): "ok" | "run" | "warn" | "err" | "muted" {
  const s = state.toLowerCase();
  if (s.includes("wait") || s.includes("block") || s.includes("approval") || s.includes("need")) return "warn";
  if (s.includes("work") || s.includes("run") || s.includes("active") || s.includes("streaming")) return "run";
  if (s.includes("fail") || s.includes("err") || s.includes("offline") || s.includes("unreach")) return "err";
  if (s.includes("done") || s.includes("complete") || s.includes("online") || s.includes("ready")) return "ok";
  return "muted";
}

function extractSessions(data: Record<string, any>): { waiting: RadarSession[]; working: RadarSession[]; recent: RadarSession[] } {
  const waiting: RadarSession[] = [];
  const working: RadarSession[] = [];
  const recent: RadarSession[] = [];

  if (Array.isArray(data.waitingOnOperator) || Array.isArray(data.workingNow) || Array.isArray(data.recentlyFinished)) {
    if (Array.isArray(data.waitingOnOperator)) waiting.push(...data.waitingOnOperator);
    if (Array.isArray(data.workingNow)) working.push(...data.workingNow);
    if (Array.isArray(data.recentlyFinished)) recent.push(...data.recentlyFinished);
    return { waiting, working, recent };
  }

  const list: RadarSession[] = Array.isArray(data.sessions)
    ? data.sessions
    : Array.isArray(data.items)
      ? data.items
      : [];

  for (const s of list) {
    const st = sessionState(s);
    const hasBlocker = Array.isArray(s.blockers) && s.blockers.length > 0;
    if (hasBlocker || st.includes("wait") || st.includes("block") || st.includes("approval")) {
      waiting.push(s);
    } else if (st.includes("work") || st.includes("run") || st.includes("active")) {
      working.push(s);
    } else {
      recent.push(s);
    }
  }
  return { waiting, working, recent };
}

function extractMachines(data: Record<string, any>): MeshMachine[] {
  if (Array.isArray(data.machines)) return data.machines;
  if (Array.isArray(data.hosts)) return data.hosts;
  if (Array.isArray(data.nodes)) return data.nodes;
  return [];
}

function openFileInTab(filePath: string) {
  if (!filePath.startsWith("/")) return;
  void app
    .request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: `file://${filePath}` },
      },
      ToggleAuxPaneResult,
    )
    .catch(() => {});
}

function attachContext(text: string, label = "Attached to next chat message.") {
  void app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
  notice = label;
  render();
}

async function refresh(nextMode?: "local" | "fleet" | "hosts") {
  if (nextMode) mode = nextMode;
  const queryMode = mode === "brief" ? "local" : mode;
  loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_radar_snapshot",
      arguments: { mode: queryMode, limit: 20 },
    });
    const sc = (res as any)?.structuredContent;
    if (sc && typeof sc === "object") {
      rawData = sc;
    }
  } catch {
    notice = "Unable to refresh radar.";
  } finally {
    loading = false;
    render();
  }
}

async function togglePeek(ref: string, host?: string) {
  if (expandedRef === ref) {
    expandedRef = null;
    render();
    return;
  }
  expandedRef = ref;
  if (peekCache.has(ref)) {
    render();
    return;
  }
  peekLoadingRef = ref;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_session_peek",
      arguments: { ref, ...(host ? { on: host } : {}) },
    });
    const sc = (res as any)?.structuredContent as SessionBrief | undefined;
    if (sc) peekCache.set(ref, sc);
  } catch {
    // Keep inline summary
  } finally {
    peekLoadingRef = null;
    render();
  }
}

function renderBriefBlock(brief: SessionBrief, canContext: boolean, canMessage: boolean): string {
  const files = brief.touchedFiles ?? [];
  const blockers = brief.blockers ?? [];
  const actions = brief.recentActions ?? [];
  const ref = brief.ref || "session";
  return `
    <div class="inspector">
      <div class="kv-grid">
        ${brief.harness ? `<span class="kv-k">Harness</span><span class="kv-v">${esc(brief.harness)}</span>` : ""}
        ${brief.nodeId ? `<span class="kv-k">Host</span><span class="kv-v">${esc(brief.nodeId)}</span>` : ""}
        ${brief.repo || brief.branch ? `<span class="kv-k">Repo</span><span class="kv-v">${esc([brief.repo, brief.branch].filter(Boolean).join(" · "))}</span>` : ""}
        ${brief.goal ? `<span class="kv-k">Goal</span><span class="kv-v">${esc(brief.goal)}</span>` : ""}
        ${brief.latestIntent ? `<span class="kv-k">Latest</span><span class="kv-v">${esc(brief.latestIntent)}</span>` : ""}
      </div>
      ${blockers.length ? `<div class="err-quote">${blockers.map((b) => `• ${esc(b)}`).join("\n")}</div>` : ""}
      ${
        files.length
          ? `<div class="files">
              ${files.slice(0, 8).map((f) => `<button class="pill" data-open-file="${esc(f)}" type="button" title="${esc(f)}">${esc(basename(f))}</button>`).join("")}
            </div>`
          : ""
      }
      ${
        actions.length
          ? `<div class="tail">
              ${actions.slice(-6).map((a) => {
                const text = typeof a === "string" ? a : (a.summary || a.tool || a.kind || "");
                const kind = typeof a === "string" ? "act" : (a.kind || a.tool || "act");
                return `<div class="tail-row"><span class="tail-ts">·</span><span class="tail-kind">${esc(kind)}</span><span class="tail-msg">${esc(text)}</span></div>`;
              }).join("")}
            </div>`
          : ""
      }
      <div class="inline-actions">
        ${canContext ? `<button class="btn" data-attach-ref="${esc(ref)}" type="button">Attach Brief</button>` : ""}
        ${canMessage ? `<button class="btn" data-nudge-ref="${esc(ref)}" type="button">Ask in Chat</button>` : ""}
      </div>
    </div>
  `;
}

function renderSessionRows(title: string, list: RadarSession[], canContext: boolean, canMessage: boolean): string {
  if (!list.length) return "";
  return `
    <div class="section">
      <div class="sec-bar"><span class="sec-head">${esc(title)}</span><span class="muted-dim">${list.length}</span></div>
      <div class="ledger-rule"></div>
      ${list
        .map((s) => {
          const ref = sessionRef(s);
          const st = sessionState(s);
          const tone = toneForState(st);
          const label = s.linkedAgentId || s.agentId || s.harness || ref.slice(0, 14);
          const host = s.machine || s.host || s.nodeId || "";
          const headline = s.headline || s.goal || s.latestIntent || s.summary || (s.repo ? `${basename(s.repo)}${s.branch ? ` (${s.branch})` : ""}` : "—");
          const isOpen = expandedRef === ref;
          const brief = peekCache.get(ref);
          return `
            <div class="ledger-row ledger-row-radar ${isOpen ? "selected" : ""}" data-peek-ref="${esc(ref)}" data-peek-host="${esc(host)}">
              <div class="cell-primary">
                <span class="chev">${isOpen ? "▾" : "▸"}</span>
                <span class="dot dot-${tone}"></span>
                <span class="row-label">${esc(label)}</span>
                ${host ? `<span class="row-id-tag">@${esc(host)}</span>` : ""}
              </div>
              <span class="row-sub">${esc(headline)}</span>
              <span class="muted-dim col-r">${esc(relAge(s.updatedAt ?? s.lastActivityAt))}</span>
            </div>
            ${
              isOpen
                ? peekLoadingRef === ref
                  ? `<div class="inspector"><div class="empty">Loading session brief…</div></div>`
                  : renderBriefBlock(
                      brief ?? {
                        ref,
                        harness: s.harness,
                        nodeId: host || undefined,
                        repo: s.repo || s.project,
                        branch: s.branch,
                        goal: s.goal || s.headline,
                        latestIntent: s.latestIntent,
                        blockers: s.blockers,
                        touchedFiles: s.touchedFiles || s.changedFiles,
                      },
                      canContext,
                      canMessage,
                    )
                : ""
            }
          `;
        })
        .join("")}
    </div>
  `;
}

function renderMachines(machines: MeshMachine[], canContext: boolean, canMessage: boolean): string {
  if (!machines.length) {
    return `<div class="empty">No mesh hosts reported.</div>`;
  }
  return `
    <div class="section">
      <div class="sec-bar"><span class="sec-head">Mesh Hosts</span><span class="muted-dim">${machines.length}</span></div>
      <div class="ledger-rule"></div>
      ${machines
        .map((m) => {
          const name = m.name || m.hostName || m.nodeId || m.id || "host";
          const online = m.reachable !== false && m.online !== false && !m.reason;
          const tone = online ? "ok" : "err";
          const projects = (m.projects ?? []).slice(0, 6);
          return `
            <div class="inspector" style="padding-left: 8px;">
              <div class="head">
                <div class="head-left">
                  <span class="dot dot-${tone}"></span>
                  <span class="agent">${esc(name)}</span>
                  ${m.local || m.isLocal ? `<span class="meta-tag">local</span>` : ""}
                  <span class="muted-dim">${esc(online ? (m.status || "online") : (m.reason || "unreachable"))}</span>
                </div>
                <div class="head-right">
                  ${canContext ? `<button class="btn btn-ghost" data-attach-host="${esc(name)}" type="button">Attach</button>` : ""}
                  ${canMessage ? `<button class="btn btn-ghost" data-ask-host="${esc(name)}" type="button">Target</button>` : ""}
                </div>
              </div>
              ${
                projects.length
                  ? `<div class="files">
                      ${projects
                        .map((p) => {
                          const path = typeof p === "string" ? p : (p.path || p.name || "");
                          const label = typeof p === "string" ? basename(p) : (p.name || basename(path));
                          return `<button class="pill" data-attach-path="${esc(path)}" type="button" title="${esc(path)}">${esc(label)}</button>`;
                        })
                        .join("")}
                    </div>`
                  : ""
              }
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);

  const isSingleBrief = mode === "brief" || (typeof rawData.goal === "string" && !Array.isArray(rawData.sessions) && !Array.isArray(rawData.machines));
  const { waiting, working, recent } = extractSessions(rawData);
  const machines = extractMachines(rawData);
  const totalSessions = waiting.length + working.length + recent.length;

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          <span class="title">Scout Radar</span>
          <span class="muted-dim">${isSingleBrief ? "brief" : `${totalSessions} sessions · ${machines.length} hosts`}</span>
        </div>
        <div class="head-right">
          <button class="pill ${mode === "local" ? "pill-active" : ""}" data-mode="local" type="button">Local</button>
          <button class="pill ${mode === "fleet" ? "pill-active" : ""}" data-mode="fleet" type="button">Fleet</button>
          <button class="pill ${mode === "hosts" ? "pill-active" : ""}" data-mode="hosts" type="button">Hosts</button>
          <button class="btn btn-ghost btn-icon-only ${loading ? "btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh">
            <svg class="btn-icon ${loading ? "btn-spin" : ""}" viewBox="0 0 16 16" fill="none"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          isSingleBrief
            ? renderBriefBlock(rawData as SessionBrief, canContext, canMessage)
            : mode === "hosts"
              ? renderMachines(machines, canContext, canMessage)
              : `
                ${renderSessionRows("Waiting on Operator", waiting, canContext, canMessage)}
                ${renderSessionRows("Working Now", working, canContext, canMessage)}
                ${renderSessionRows("Recent Sessions", recent, canContext, canMessage)}
                ${!totalSessions ? `<div class="empty">No active or recent sessions in this window.</div>` : ""}
                ${machines.length > 0 && mode === "fleet" ? renderMachines(machines, canContext, canMessage) : ""}
              `
        }
      </div>

      ${
        canMessage
          ? `<form class="flight-dock" id="dock-form">
              <input class="flight-dock-input" id="dock-input" type="text" value="${esc(nudgeDraft)}" placeholder="Ask or route work across Scout agents…" />
              <button class="flight-dock-btn ${nudgeDraft.trim() ? "" : "flight-dock-btn-idle"}" type="submit">Send</button>
            </form>`
          : ""
      }
    </div>
  `;

  root.querySelectorAll<HTMLElement>("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.dataset.mode as "local" | "fleet" | "hosts";
      void refresh(m);
    });
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => void refresh());

  root.querySelectorAll<HTMLElement>("[data-peek-ref]").forEach((row) => {
    row.addEventListener("click", () => {
      const ref = row.dataset.peekRef;
      if (ref) void togglePeek(ref, row.dataset.peekHost || undefined);
    });
  });

  root.querySelectorAll<HTMLElement>("[data-open-file]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const p = btn.dataset.openFile;
      if (p) openFileInTab(p);
    });
  });

  root.querySelectorAll<HTMLElement>("[data-attach-ref]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ref = btn.dataset.attachRef ?? "";
      const brief = peekCache.get(ref) ?? rawData;
      attachContext(`Scout session ${ref}:\n${JSON.stringify(brief, null, 2)}`, `Attached brief for ${ref}.`);
    });
  });

  root.querySelectorAll<HTMLElement>("[data-nudge-ref]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ref = btn.dataset.nudgeRef ?? "";
      void app.sendMessage({ role: "user", content: [{ type: "text", text: `Inspect and follow up on Scout session ${ref}.` }] }).catch(() => {});
    });
  });

  root.querySelectorAll<HTMLElement>("[data-attach-host]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const host = btn.dataset.attachHost ?? "";
      attachContext(`Target Scout mesh host: ${host}`, `Attached host ${host}.`);
    });
  });

  root.querySelectorAll<HTMLElement>("[data-ask-host]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const host = btn.dataset.askHost ?? "";
      void app.sendMessage({ role: "user", content: [{ type: "text", text: `Route the next task to Scout host ${host}.` }] }).catch(() => {});
    });
  });

  root.querySelectorAll<HTMLElement>("[data-attach-path]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.attachPath ?? "";
      attachContext(`Project path: ${p}`, `Attached ${basename(p)}.`);
    });
  });

  const input = document.getElementById("dock-input") as HTMLInputElement | null;
  input?.addEventListener("input", () => {
    nudgeDraft = input.value;
  });
  document.getElementById("dock-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = nudgeDraft.trim();
    if (!text) return;
    nudgeDraft = "";
    render();
    void app.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => {});
  });
}

function hydrate(result: any) {
  let sc = result?.structuredContent;
  if (!sc && Array.isArray(result?.content)) {
    const first = result.content.find((c: any) => c?.type === "text")?.text;
    if (typeof first === "string" && first.trim().startsWith("{")) {
      try { sc = JSON.parse(first); } catch {}
    }
  }
  if (!sc || typeof sc !== "object") return;
  rawData = sc;
  if (Array.isArray(sc.machines) && !Array.isArray(sc.sessions) && !Array.isArray(sc.workingNow)) {
    mode = "hosts";
  } else if (Array.isArray(sc.waitingOnOperator) || Array.isArray(sc.workingNow)) {
    mode = "fleet";
  } else if (typeof sc.goal === "string" && !Array.isArray(sc.sessions)) {
    mode = "brief";
  } else {
    mode = "local";
  }
  render();
}

app.ontoolinput = () => {
  loading = true;
  render();
};
app.ontoolresult = (result) => {
  loading = false;
  hydrate(result);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

void app.connect().then(() => {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
});

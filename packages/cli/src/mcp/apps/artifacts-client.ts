import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { avatar, branchTag, dot, harnessTag, hostTag, inlineCode, scoutMark } from "./ui-kit";
import { z } from "zod";

type ShowItem = {
  id: string;
  title?: string;
  caption?: string;
  url?: string;
  paths?: string[];
  questions?: string[];
  audience?: string;
  createdAt?: number;
  author?: string;
};

type FlightItem = {
  id: string;
  state: string;
  phase?: string;
  terminal?: boolean;
  canCancel?: boolean;
  host?: string;
  harness?: string;
  project?: string;
  title?: string;
  prompt?: string;
  output?: string;
  durationMs?: number;
  targetAgentId?: string;
  summary?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  followUrl?: string;
  workUrl?: string;
  files?: string[];
};

type PreviewPayload = {
  ok: boolean;
  path: string;
  name: string;
  ext: string;
  kind: "image" | "text" | "binary" | "error";
  mime: string;
  size: number;
  truncated?: boolean;
  lineCount?: number;
  content?: string;
  dataUri?: string;
  error?: string;
};

type ArtifactsPayload = {
  generatedAt?: number;
  counts?: { shows: number; flights: number; activeFlights?: number };
  shows?: ShowItem[];
  flights?: FlightItem[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();
const app = new App({ name: "Scout Artifacts & Flights", version: "0.3.1" }, {});

type ControlPlaneTab = "all" | "radar" | "flights" | "rooms" | "decisions" | "artifacts" | "desktop";

let payload: ArtifactsPayload = { shows: [], flights: [] };
let activeTab: ControlPlaneTab = "all";
let flightFilter: "all" | "live" | "failed" = "all";
let loading = false;
let refreshSpinning = false;
let refreshSpinFallbackTimer: number | null = null;
let lastPayloadSignature = "";
let expandedFlightId: string | null = null;
let expandedShowId: string | null = null;
let inspectorTarget: { kind: "flight"; id: string } | { kind: "show"; id: string } | null = null;
let selectedTail: {
  flightId: string;
  phase: string;
  events: Array<{ ts?: number; kind?: string; summary?: string }>;
  summary?: string;
} | null = null;
let activePreview: PreviewPayload | null = null;
let previewLoadingPath: string | null = null;
let statusBanner: string | null = null;
let openFollowFlightId: string | null = null;
let followFrameNonce = 0;

// Lazy-loaded unified Control Plane state
let radarData: Record<string, any> | null = null;
let radarLoading = false;
let expandedRadarRef: string | null = null;
let radarBriefs = new Map<string, Record<string, any>>();
let roomsData: Record<string, any> | null = null;
let roomsLoading = false;
let roomsDraft = "";
let decisionsData: Array<Record<string, any>> | null = null;
let decisionsLoading = false;
let desktopData: Record<string, any> | null = null;
let desktopLoading = false;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function basename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDurationMs(ms?: number): string {
  if (!ms || ms < 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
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

function stateTone(state: string): "ok" | "err" | "warn" | "run" | "muted" {
  const s = state.toLowerCase();
  if (s === "completed" || s === "done") return "ok";
  if (s === "cancelled" || s === "canceled") return "muted";
  if (s === "failed" || s === "error") return "err";
  if (s === "waiting" || s === "blocked") return "warn";
  return "run";
}

function stateLabel(state: string): string {
  const s = state.toLowerCase();
  if (s === "completed" || s === "done") return "Done";
  if (s === "running" || s === "active" || s === "in_progress") return "Working";
  if (s === "waking" || s === "starting" || s === "dispatching") return "Waking";
  if (s === "queued") return "Queued";
  if (s === "waiting" || s === "blocked") return "Waiting";
  if (s === "cancelled" || s === "canceled") return "Cancelled";
  if (s === "failed" || s === "error") return "Failed";
  return state.charAt(0).toUpperCase() + state.slice(1).toLowerCase();
}

function shortAgentLabel(agentId?: string): string {
  if (!agentId) return "scout";
  return agentId
    .replace(/\.air-local$/i, "")
    .replace(/\.local$/i, "");
}

function cleanErrorExcerpt(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, any>;
      const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    } catch {
      const match = trimmed.match(/"message"\s*:\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    }
  }
  return trimmed.replace(/\s+/g, " ");
}

const BOILERPLATE_REPLY_RE = /^[\w .:@/-]+ replied\.?$/i;

function isBoilerplateSummary(text?: string): boolean {
  if (!text) return true;
  return BOILERPLATE_REPLY_RE.test(text.trim());
}

function firstMeaningfulLine(raw?: string, maxLen = 112): string {
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^#+\s+/, "")
      .replace(/^[-*•>]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length >= 4) {
      return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned;
    }
  }
  return "";
}

function flightHeadline(f: FlightItem): string {
  const fromTitle = firstMeaningfulLine(f.title, 112);
  if (fromTitle) return fromTitle;
  const fromPrompt = firstMeaningfulLine(f.prompt, 112);
  if (fromPrompt) return fromPrompt;
  if (!isBoilerplateSummary(f.summary)) {
    const fromSummary = firstMeaningfulLine(f.summary, 112);
    if (fromSummary) return fromSummary;
  }
  const fromOutput = firstMeaningfulLine(f.output, 112);
  if (fromOutput) return fromOutput;
  return shortAgentLabel(f.targetAgentId || f.id);
}

function flightExcerpt(f: FlightItem, headline: string, isCancelled: boolean): { text: string; isError: boolean } {
  const cleanErr = isCancelled ? "" : cleanErrorExcerpt(f.error);
  if (cleanErr) return { text: cleanErr, isError: true };

  const normalize = (s?: string) => (s ?? "").replace(/\s+/g, " ").trim();
  const normHead = headline.replace(/…$/, "").toLowerCase();
  const candidates = [
    normalize(f.output),
    isBoilerplateSummary(f.summary) ? "" : normalize(f.summary),
    normalize(f.prompt),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.toLowerCase() === normHead) continue;
    if (normHead.length > 16 && candidate.toLowerCase().startsWith(normHead)) {
      const rest = candidate.slice(normHead.length).replace(/^[\s.:—–-]+/, "").trim();
      if (rest.length >= 8) return { text: rest, isError: false };
      continue;
    }
    return { text: candidate, isError: false };
  }

  if (isCancelled) return { text: "Stopped before completion", isError: false };
  return { text: "", isError: false };
}

function displayShowMeta(item: ShowItem): { primary: string; shortId: string; detail: string } {
  const rawTitle = (item.title ?? "").trim();
  const rawCaption = (item.caption ?? "").trim();
  const titleIsUuid = !rawTitle || UUID_RE.test(rawTitle);
  const firstCaptionLine = rawCaption.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const primary = !titleIsUuid ? rawTitle : firstCaptionLine || rawTitle || item.id;
  const shortId = item.id.slice(0, 8);
  const detail = titleIsUuid ? "" : firstCaptionLine;
  return { primary, shortId, detail };
}

function openFileInTab(filePath: string) {
  void app
    .request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: `file://${filePath}` },
      },
      ToggleAuxPaneResult,
    )
    .then((res) => {
      if ((res as any)?.isError) {
        statusBanner = "Editor tab unavailable in this view — showing inline preview.";
        render();
      }
    })
    .catch(() => {});
}

function attachText(text: string) {
  void app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
  statusBanner = "Attached to your next chat message.";
  render();
}

async function openPreview(filePath: string) {
  if (activePreview?.path === filePath) {
    activePreview = null;
    render();
    return;
  }
  previewLoadingPath = filePath;
  statusBanner = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_artifact_preview",
      arguments: { path: filePath, maxBytes: 24_000 },
    });
    activePreview = ((res as any)?.structuredContent ?? null) as PreviewPayload | null;
  } catch {
    activePreview = {
      ok: false,
      path: filePath,
      name: basename(filePath),
      ext: "",
      kind: "error",
      mime: "text/plain",
      size: 0,
      error: "Unable to load preview.",
    };
  } finally {
    previewLoadingPath = null;
    render();
  }
}

async function inspectFlightTail(flightId: string) {
  try {
    const res = await app.callServerTool({
      name: "scout_flight_tail",
      arguments: { flightId, limit: 15 },
    });
    const sc = ((res as any)?.structuredContent ?? {}) as Record<string, any>;
    selectedTail = {
      flightId,
      phase: String(sc.phase ?? sc.state ?? "unknown"),
      events: Array.isArray(sc.events) ? sc.events : [],
      summary: sc.summary ?? sc.output ?? undefined,
    };
    render();
  } catch {
    // Ignore transient failure
  }
}

async function cancelFlight(flightId: string) {
  try {
    const res = await app.callServerTool({
      name: "scout_flight_cancel",
      arguments: { flightId },
    });
    const sc = ((res as any)?.structuredContent ?? {}) as Record<string, any>;
    statusBanner = sc.detail || `Flight ${flightId}: ${sc.state ?? "updated"}`;
    await refresh();
  } catch {
    statusBanner = `Could not cancel ${flightId}.`;
    render();
  }
}

function iconRefresh(spinning = false): string {
  return `<svg class="btn-icon${spinning ? " btn-spin" : ""}" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function iconClose(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
}

function iconExternal(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 3h3.5v3.5M13 3l-5.75 5.75M6.75 4H4.5A1.5 1.5 0 0 0 3 5.5v6A1.5 1.5 0 0 0 4.5 13h6a1.5 1.5 0 0 0 1.5-1.5V9.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function clearRefreshSpinFallback() {
  if (refreshSpinFallbackTimer !== null) {
    window.clearTimeout(refreshSpinFallbackTimer);
    refreshSpinFallbackTimer = null;
  }
}

function stopRefreshSpinNow() {
  clearRefreshSpinFallback();
  refreshSpinning = false;
  const btn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
  if (!btn) return;
  btn.classList.remove("btn-refresh-busy");
  btn.removeAttribute("aria-busy");
  btn.querySelector("svg")?.classList.remove("btn-spin");
}

function updateRefreshButtonInPlace() {
  const btn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
  if (!btn) return;
  const svg = btn.querySelector("svg");
  if (loading) {
    clearRefreshSpinFallback();
    refreshSpinning = true;
    btn.classList.add("btn-refresh-busy");
    btn.setAttribute("aria-busy", "true");
    svg?.classList.add("btn-spin");
    return;
  }
  btn.classList.remove("btn-refresh-busy");
  btn.removeAttribute("aria-busy");
  if (!refreshSpinning) {
    svg?.classList.remove("btn-spin");
    return;
  }
  if (svg && !document.hidden) {
    const finish = () => {
      if (!loading) stopRefreshSpinNow();
    };
    svg.addEventListener("animationiteration", finish, { once: true });
    clearRefreshSpinFallback();
    refreshSpinFallbackTimer = window.setTimeout(() => {
      svg.removeEventListener("animationiteration", finish);
      finish();
    }, 700);
  } else {
    stopRefreshSpinNow();
  }
}

function payloadSignature(p: ArtifactsPayload): string {
  return JSON.stringify({
    shows: p.shows ?? [],
    flights: (p.flights ?? []).map((f) => ({
      id: f.id,
      state: f.state,
      phase: f.phase,
      terminal: f.terminal,
      canCancel: f.canCancel,
      summary: f.summary,
      title: f.title,
      output: f.output,
      error: f.error,
      completedAt: f.completedAt,
      followUrl: f.followUrl,
      files: f.files,
    })),
  });
}

async function refresh() {
  if (loading) return;
  loading = true;
  updateRefreshButtonInPlace();
  let changed = false;
  try {
    const res = await app.callServerTool({
      name: "scout_artifacts",
      arguments: { limit: 25 },
    });
    const sc = ((res as any)?.structuredContent ?? {}) as ArtifactsPayload;
    const next: ArtifactsPayload = {
      generatedAt: sc.generatedAt ?? Date.now(),
      counts: sc.counts,
      shows: Array.isArray(sc.shows) ? sc.shows : [],
      flights: Array.isArray(sc.flights) ? sc.flights : [],
    };
    const nextSig = payloadSignature(next);
    if (nextSig !== lastPayloadSignature) {
      lastPayloadSignature = nextSig;
      payload = next;
      changed = true;
    }
  } catch {
    // Keep prior payload
  } finally {
    loading = false;
    if (changed) {
      render();
    }
    updateRefreshButtonInPlace();
  }
}

function renderPreviewDrawer(canContext: boolean): string {
  if (previewLoadingPath) {
    return `<div class="preview-box"><div class="empty">Loading preview for ${escapeHtml(basename(previewLoadingPath))}…</div></div>`;
  }
  if (!activePreview) return "";
  const p = activePreview;
  return `
    <div class="preview-box">
      <div class="preview-head">
        <div class="brand">
          <span class="preview-name" title="${escapeHtml(p.path)}">${escapeHtml(p.name)}</span>
          <span class="muted-dim" title="${escapeHtml(p.mime)}">${escapeHtml(formatBytes(p.size))}</span>
        </div>
        <div class="inline-actions">
          <button class="btn btn-ghost" id="btn-preview-tab" type="button">Open in Tab</button>
          ${canContext ? `<button class="btn btn-ghost" id="btn-preview-attach" type="button">Attach</button>` : ""}
          <button class="btn btn-ghost btn-icon-only" id="btn-preview-close" type="button" title="Close preview" aria-label="Close preview">${iconClose()}</button>
        </div>
      </div>
      ${
        !p.ok
          ? `<div class="err-quote">${escapeHtml(p.error ?? "Unreadable artifact.")}</div>`
          : p.kind === "image" && p.dataUri
            ? `<img class="preview-img" src="${p.dataUri}" alt="${escapeHtml(p.name)}" />`
            : p.kind === "text" && typeof p.content === "string"
              ? `<pre class="preview-code">${escapeHtml(p.content)}</pre>${p.truncated ? `<div class="muted-dim">First ${p.lineCount ?? 0} lines</div>` : ""}`
              : `<div class="empty">Binary file · ${escapeHtml(p.mime)}</div>`
      }
    </div>
  `;
}

async function loadRadarTab() {
  if (radarLoading) return;
  radarLoading = true;
  render();
  try {
    const res = await app.callServerTool({ name: "scout_radar_snapshot", arguments: { mode: "local", limit: 20 } });
    radarData = ((res as any)?.structuredContent ?? { sessions: [], machines: [] }) as Record<string, any>;
  } catch {
    radarData = { sessions: [], machines: [] };
  } finally {
    radarLoading = false;
    render();
  }
}

async function loadRoomsTab() {
  if (roomsLoading) return;
  roomsLoading = true;
  render();
  try {
    const res = await app.callServerTool({ name: "scout_rooms_snapshot", arguments: { view: "inbox", limit: 25 } });
    roomsData = ((res as any)?.structuredContent ?? { messages: [] }) as Record<string, any>;
  } catch {
    roomsData = { messages: [] };
  } finally {
    roomsLoading = false;
    render();
  }
}

async function loadDecisionsTab() {
  if (decisionsLoading) return;
  decisionsLoading = true;
  render();
  try {
    const res = await app.callServerTool({ name: "scout_decisions_snapshot", arguments: { all: false } });
    const sc = (res as any)?.structuredContent ?? {};
    decisionsData = Array.isArray(sc.decisions) ? sc.decisions : sc.decision ? [sc.decision] : [];
  } catch {
    decisionsData = [];
  } finally {
    decisionsLoading = false;
    render();
  }
}

async function loadDesktopTab() {
  if (desktopLoading) return;
  desktopLoading = true;
  render();
  try {
    const res = await app.callServerTool({ name: "scout_viewport_snapshot", arguments: { includeWindows: true } });
    desktopData = ((res as any)?.structuredContent ?? { windows: [], displays: [] }) as Record<string, any>;
  } catch {
    desktopData = { windows: [], displays: [] };
  } finally {
    desktopLoading = false;
    render();
  }
}

async function refreshActive() {
  if (activeTab === "radar") return loadRadarTab();
  if (activeTab === "rooms") return loadRoomsTab();
  if (activeTab === "decisions") return loadDecisionsTab();
  if (activeTab === "desktop") return loadDesktopTab();
  return refresh();
}

function renderRadarTab(canContext: boolean, canMessage: boolean): string {
  if (radarLoading && !radarData) return `<div class="empty">Loading live session radar…</div>`;
  const sessions: Array<Record<string, any>> = Array.isArray(radarData?.sessions) ? radarData.sessions : [];
  const machines: Array<Record<string, any>> = Array.isArray(radarData?.machines) ? radarData.machines : [];
  return `
    <section class="section">
      <div class="sec-bar"><span class="sec-head">Observed Sessions</span><span class="muted-dim">${sessions.length}</span></div>
      ${
        sessions.length === 0
          ? `<div class="empty">No active or recent observed sessions.</div>`
          : `<div class="ledger-rule"></div>
            ${sessions
              .map((s) => {
                const ref = String(s.ref || s.id || s.sessionId || s.linkedAgentId || "session");
                const st = String(s.state || s.activity || s.status || "idle").toLowerCase();
                const tone = st.includes("wait") || st.includes("block") ? "warn" : st.includes("work") || st.includes("run") || st.includes("active") ? "run" : "muted";
                const label = String(s.linkedAgentId || s.harness || ref.slice(0, 14));
                const summary = String(s.headline || s.goal || s.repo || "—");
                const host = String(s.machine || s.host || s.nodeId || "");
                const isOpen = expandedRadarRef === ref;
                const brief = radarBriefs.get(ref);
                return `
                  <div class="ledger-row ledger-row-radar ${isOpen ? "selected" : ""}" data-panel-peek="${escapeHtml(ref)}">
                    <div class="cell-primary">
                      <svg class="chev ${isOpen ? "chev-open" : ""}" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" stroke="currentColor" stroke-width="1.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
                      ${dot(tone, tone === "run")}
                      <span class="row-label">${escapeHtml(label)}</span>
                    </div>
                    <div class="radar-row-main">
                      <span class="row-sub" title="${escapeHtml(summary)}">${escapeHtml(summary)}</span>
                      ${host || s.branch ? `<span class="tag-row">${hostTag(host)}${branchTag(s.branch ? String(s.branch) : undefined)}</span>` : ""}
                    </div>
                    <span class="muted-dim col-r">${escapeHtml(relAge(s.updatedAt ?? s.lastActivityAt))}</span>
                  </div>
                  ${
                    isOpen
                      ? `<div class="inspector brief">
                          <div class="kv-grid">
                            <span class="kv-k">Ref</span><span class="kv-v">${escapeHtml(ref)}</span>
                            ${brief?.branch || s.branch ? `<span class="kv-k">Branch</span><span class="kv-v">${escapeHtml(String(brief?.branch ?? s.branch))}</span>` : ""}
                            ${brief?.goal ? `<span class="kv-k">Goal</span><span class="kv-v kv-prose">${escapeHtml(String(brief.goal))}</span>` : ""}
                          </div>
                          <div class="inline-actions">
                            ${canContext ? `<button class="btn" data-attach-radar="${escapeHtml(ref)}" type="button">Attach</button>` : ""}
                            ${canMessage ? `<button class="btn" data-ask-radar="${escapeHtml(ref)}" type="button">Follow up</button>` : ""}
                          </div>
                        </div>`
                      : ""
                  }
                `;
              })
              .join("")}`
      }
    </section>
    ${
      machines.length > 0
        ? `<section class="section">
            <div class="sec-bar"><span class="sec-head">Mesh Hosts</span><span class="muted-dim">${machines.length}</span></div>
            <div class="ledger-rule"></div>
            ${machines
              .map((m) => {
                const name = String(m.name || m.hostName || m.nodeId || m.id || "host");
                const ok = m.reachable !== false && m.online !== false && !m.reason;
                return `
                  <div class="ledger-row ledger-row-radar">
                    <div class="cell-primary">
                      ${dot(ok ? "ok" : "err")}
                      <span class="row-label">${escapeHtml(name)}</span>
                    </div>
                    <span class="row-sub">${escapeHtml(String(ok ? (m.status || "online") : (m.reason || "offline")))}</span>
                    <span class="muted-dim col-r">${m.local || m.isLocal ? "local" : "mesh"}</span>
                  </div>
                `;
              })
              .join("")}
          </section>`
        : ""
    }
  `;
}

function renderRoomsTab(canContext: boolean): string {
  if (roomsLoading && !roomsData) return `<div class="empty">Loading rooms & inbox…</div>`;
  const inbox: Array<Record<string, any>> = Array.isArray(roomsData?.messages) ? roomsData.messages : [];
  const shared: Array<Record<string, any>> = Array.isArray(roomsData?.sharedMessages) ? roomsData.sharedMessages : [];
  const list = inbox.length > 0 ? inbox : shared;
  const targetChannel = String(roomsData?.channel || "shared");
  return `
    <section class="section">
      <div class="sec-bar"><span class="sec-head">${inbox.length > 0 ? "Inbox" : `#${escapeHtml(targetChannel)}`}</span><span class="muted-dim">${list.length}</span></div>
      ${
        list.length === 0
          ? `<div class="empty">No recent broker messages.</div>`
          : `<div class="room-list">
              ${list
                .slice(-16)
                .map((m, idx) => {
                  const author = String(m.senderId || m.author || m.from || "agent");
                  const body = String(m.body || m.text || m.summary || "");
                  return `
                    <div class="room-msg">
                      ${avatar(author)}
                      <div class="room-msg-head">
                        <div class="head-left">
                          <span class="agent" title="${escapeHtml(author)}">${escapeHtml(author)}</span>
                          ${m.channel ? `<span class="meta-tag">#${escapeHtml(String(m.channel))}</span>` : ""}
                          <span class="muted-dim">${escapeHtml(relAge(m.createdAt ?? m.ts))}</span>
                        </div>
                        ${canContext ? `<div class="room-msg-actions"><button class="btn btn-ghost" data-pull-room-msg="${idx}" type="button">Pull</button></div>` : ""}
                      </div>
                      ${m.replyToMessageId ? `<span class="reply-ref">in thread <span class="mono">${escapeHtml(String(m.replyToMessageId).slice(0, 8))}</span></span>` : ""}
                      <div class="room-msg-body">${escapeHtml(body)}</div>
                    </div>
                  `;
                })
                .join("")}
            </div>`
      }
      <form class="flight-dock" id="panel-room-form" style="margin-top:8px;border:1px solid var(--s-line);border-radius:6px;">
        <input class="flight-dock-input" id="panel-room-input" type="text" value="${escapeHtml(roomsDraft)}" placeholder="Message #${escapeHtml(targetChannel)}…" />
        <button class="flight-dock-btn ${roomsDraft.trim() ? "" : "flight-dock-btn-idle"}" type="submit">Post</button>
      </form>
    </section>
  `;
}

function renderDecisionsTab(canContext: boolean, canMessage: boolean): string {
  if (decisionsLoading && !decisionsData) return `<div class="empty">Loading operator decisions…</div>`;
  const list = decisionsData ?? [];
  if (list.length === 0) return `<div class="empty">No open operator decisions.</div>`;
  return `
    <section class="section">
      <div class="sec-bar"><span class="sec-head">Open Decisions</span><span class="muted-dim">${list.length}</span></div>
      <div class="decision-list">
      ${list
        .map((d, idx) => {
          const id = String(d.id || d.questionId || d.taskId || `dec-${idx}`);
          const title = String(d.card?.title || d.title || d.question || d.prompt || `Decision ${id}`);
          const body = String(d.card?.summary || d.summary || d.context || "");
          const options: unknown[] = Array.isArray(d.card?.options) ? d.card.options : Array.isArray(d.options) ? d.options : [];
          const kind = String(d.card?.kind || d.kind || "decision");
          return `
            <article class="decision decision-open">
              <div class="decision-head">
                <div style="min-width:0;">
                  <div class="decision-title">${escapeHtml(title)}</div>
                  <div class="decision-meta"><span class="state-cell state-open">${dot("warn")}open</span><span>${escapeHtml(kind)}</span></div>
                </div>
                ${canContext ? `<button class="btn btn-ghost" data-attach-dec="${idx}" type="button">Attach</button>` : ""}
              </div>
              ${body && body !== title ? `<div class="decision-body">${escapeHtml(body)}</div>` : ""}
              ${
                options.length && canMessage
                  ? `<div class="opt-row" role="group" aria-label="Answer options">
                      ${options
                        .map((o, i) => {
                          const lbl = typeof o === "string" ? o : String((o as any)?.label || (o as any)?.title || (o as any)?.id || "Option");
                          return `<button class="opt-btn" data-answer-dec="${escapeHtml(id)}" data-answer-val="${escapeHtml(lbl)}" type="button">${i < 9 ? `<kbd class="opt-key">${i + 1}</kbd>` : ""}<span>${escapeHtml(lbl)}</span></button>`;
                        })
                        .join("")}
                    </div>`
                  : ""
              }
            </article>
          `;
        })
        .join("")}
      </div>
    </section>
  `;
}

function renderDesktopTab(): string {
  if (desktopLoading && !desktopData) return `<div class="empty">Loading desktop & computer state…</div>`;
  const status = desktopData?.status as Record<string, any> | undefined;
  const ds = desktopData?.driveStatus as Record<string, any> | undefined;
  const lease = ds?.active ?? ds?.activeLease ?? (Array.isArray(ds?.leases) ? ds.leases.find((l: any) => l?.active || l?.state === "active") : null);
  const windows: Array<Record<string, any>> = Array.isArray(desktopData?.windows) ? desktopData.windows : [];
  return `
    <section class="section">
      <div class="sec-bar">
        <span class="sec-head">Scout Computer</span>
        <div class="inline-actions">
          ${lease ? `<button class="btn btn-ghost" data-vp-ctrl="pip" type="button">PiP</button><button class="btn btn-ghost" data-vp-ctrl="release" type="button">Release</button>` : ""}
          <button class="btn btn-ghost" data-vp-ctrl="undo_wm" type="button">Undo WM</button>
        </div>
      </div>
      <div class="kv-grid">
        <span class="kv-k">Status</span><span class="kv-v">${status?.available ? "Reachable" : "Unavailable"}</span>
        <span class="kv-k">Drive</span><span class="kv-v">${lease ? escapeHtml(String(lease.task || lease.leaseId || "Active lease")) : "Idle"}</span>
        <span class="kv-k">Windows</span><span class="kv-v">${windows.length} visible</span>
      </div>
      ${
        windows.length > 0
          ? `<div class="ledger-rule" style="margin-top:10px;"></div>
            ${windows
              .slice(0, 12)
              .map((w) => `
                <div class="ledger-row ledger-row-radar">
                  <div class="cell-primary">
                    <span class="row-label">${escapeHtml(String(w.app || w.bundleId || `#${w.windowId}`))}</span>
                  </div>
                  <span class="row-sub">${escapeHtml(String(w.bundleId || ""))}</span>
                  <span class="muted-dim col-r">d${escapeHtml(String(w.display ?? 0))}</span>
                </div>
              `)
              .join("")}`
          : ""
      }
    </section>
  `;
}

function renderShowDetailContent(
  item: ShowItem,
  idx: number,
  canOpenLinks: boolean,
  canContext: boolean,
  inPane: boolean,
): string {
  const meta = displayShowMeta(item);
  const paths = item.paths ?? [];
  return `
    ${
      inPane
        ? `<div class="cp-insp-head">
            <div class="cp-row-meta" style="padding-left:0;">
              <span class="mono">${escapeHtml(meta.shortId)}</span>
              <span>${escapeHtml(relAge(item.createdAt))}</span>
              ${item.audience ? `<span class="meta-tag">${escapeHtml(item.audience)}</span>` : ""}
            </div>
            <div class="cp-insp-title">${inlineCode(meta.primary)}</div>
          </div>`
        : ""
    }
    <div class="kv-grid">
      <span class="kv-k">ID</span><span class="kv-v">${escapeHtml(item.id)}</span>
      ${item.audience ? `<span class="kv-k">Audience</span><span class="kv-v">${escapeHtml(item.audience)}</span>` : ""}
      ${item.author ? `<span class="kv-k">Author</span><span class="kv-v">${escapeHtml(item.author)}</span>` : ""}
    </div>
    ${item.caption ? `<div class="inspector-copy">${inlineCode(item.caption)}</div>` : ""}
    <div class="inline-actions">
      ${paths
        .slice(0, 6)
        .map(
          (p, pIdx) =>
            `<button class="pill ${activePreview?.path === p ? "pill-active" : ""}" data-preview-show="${idx}:${pIdx}" type="button" title="${escapeHtml(p)}">${escapeHtml(basename(p))}</button>`,
        )
        .join("")}
      ${canContext ? `<button class="btn" data-attach-show="${idx}" type="button">Attach</button>` : ""}
      ${canOpenLinks && item.url ? `<button class="btn btn-ghost" data-open-url="${escapeHtml(item.url)}" type="button">Open page</button>` : ""}
    </div>
  `;
}

function renderFlightDetailContent(
  f: FlightItem,
  origIdx: number,
  canOpenLinks: boolean,
  canMessage: boolean,
  inPane: boolean,
): string {
  const phase = f.phase || f.state;
  const tone = stateTone(phase);
  const label = stateLabel(phase);
  const isCancelled = tone === "muted";
  const headline = flightHeadline(f);
  const cleanErr = isCancelled ? "" : cleanErrorExcerpt(f.error);
  const files = f.files ?? [];
  const isTailOpen = selectedTail?.flightId === f.id;
  const isWide = typeof window !== "undefined" && window.innerWidth >= 960;
  const mountFollowHere = openFollowFlightId === f.id && Boolean(f.followUrl) && (inPane ? isWide : !isWide);
  const outputCopy = (f.output ?? "").trim() || (!isBoilerplateSummary(f.summary) ? (f.summary ?? "").trim() : "");
  const promptCopy = (f.prompt ?? "").trim();
  const showPromptBlock = Boolean(promptCopy && promptCopy.toLowerCase() !== headline.toLowerCase());

  return `
    ${
      inPane
        ? `<div class="cp-insp-head">
            <div class="cp-row-meta" style="padding-left:0;">
              <span class="state-cell tone-${tone}">${dot(tone, tone === "run")}<span>${escapeHtml(label)}</span></span>
              <span class="mono">${escapeHtml(formatDurationMs(f.durationMs))}</span>
              <span class="mono">${escapeHtml(relAge(f.completedAt ?? f.startedAt))}</span>
              ${harnessTag(f.harness)}
              ${f.host ? hostTag(f.host) : ""}
            </div>
            <div class="cp-insp-title">${inlineCode(headline)}</div>
          </div>`
        : ""
    }
    <div class="kv-grid">
      <span class="kv-k">Agent</span><span class="kv-v">${escapeHtml(shortAgentLabel(f.targetAgentId || f.id))}</span>
      <span class="kv-k">Flight</span><span class="kv-v">${escapeHtml(f.id)}</span>
      ${f.project ? `<span class="kv-k">Project</span><span class="kv-v">${escapeHtml(f.project)}</span>` : ""}
      ${f.harness ? `<span class="kv-k">Harness</span><span class="kv-v">${escapeHtml(f.harness)}</span>` : ""}
      ${f.host ? `<span class="kv-k">Host</span><span class="kv-v">${escapeHtml(f.host)}</span>` : ""}
    </div>
    ${
      showPromptBlock
        ? `<div class="cp-insp-section">
            <span class="cp-insp-label">Prompt</span>
            <div class="inspector-copy">${inlineCode(promptCopy.slice(0, 460))}</div>
          </div>`
        : ""
    }
    ${
      outputCopy
        ? `<div class="cp-insp-section">
            <span class="cp-insp-label">${f.terminal ? "Result" : "Latest"}</span>
            <div class="inspector-copy">${inlineCode(outputCopy.slice(0, 680))}</div>
          </div>`
        : ""
    }
    ${cleanErr ? `<div class="err-quote">${escapeHtml(cleanErr.slice(0, 480))}</div>` : ""}
    ${
      files.length > 0
        ? `<div class="cp-insp-section">
            <span class="cp-insp-label">Files</span>
            <div class="files">
              ${files
                .slice(0, 8)
                .map(
                  (p, pIdx) =>
                    `<button class="pill ${activePreview?.path === p ? "pill-active" : ""}" data-preview-flight="${origIdx}:${pIdx}" type="button" title="${escapeHtml(p)}">${escapeHtml(basename(p))}</button>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
    <div class="inline-actions">
      ${
        f.followUrl
          ? `<button class="btn btn-follow${openFollowFlightId === f.id ? " btn-follow-active" : ""}" data-follow-flight="${escapeHtml(f.id)}" type="button">${openFollowFlightId === f.id ? "Hide details" : "Follow task"}</button>`
          : ""
      }
      <button class="btn" data-tail-flight="${escapeHtml(f.id)}" type="button">${isTailOpen ? "Hide tail" : "Tail"}</button>
      ${canMessage ? `<button class="btn" data-continue-flight="${escapeHtml(f.id)}" type="button">${f.terminal ? "Continue" : "Follow up"}</button>` : ""}
      ${canOpenLinks && f.workUrl ? `<button class="btn btn-ghost" data-open-url="${escapeHtml(f.workUrl)}" type="button">Work item</button>` : ""}
      ${f.canCancel && !f.terminal ? `<button class="btn btn-ghost btn-cancel" data-cancel-flight="${escapeHtml(f.id)}" type="button">Cancel</button>` : ""}
    </div>
    ${
      mountFollowHere && f.followUrl
        ? `<div class="follow-drawer">
            <div class="follow-bar">
              <span class="follow-url" title="${escapeHtml(f.followUrl)}">${escapeHtml(f.followUrl.replace(/^https?:\/\//, ""))}</span>
              <div class="follow-bar-actions">
                ${canMessage ? `<button class="btn btn-ghost" data-browser-url="${escapeHtml(f.followUrl)}" type="button">In-app browser</button>` : ""}
                ${canOpenLinks ? `<button class="btn btn-ghost" data-open-url="${escapeHtml(f.followUrl)}" type="button" title="Open in system browser">${iconExternal()}<span class="label-wide">External</span></button>` : ""}
                <button class="btn btn-ghost btn-icon-only" data-reload-follow="1" type="button" title="Reload" aria-label="Reload">${iconRefresh()}</button>
                <button class="btn btn-ghost btn-icon-only" data-close-follow="1" type="button" title="Close details" aria-label="Close details">${iconClose()}</button>
              </div>
            </div>
            <iframe class="follow-frame" src="${escapeHtml(followFrameNonce > 0 ? `${f.followUrl}${f.followUrl.includes("?") ? "&" : "?"}_reload=${followFrameNonce}` : f.followUrl)}" title="Scout task details" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>
          </div>`
        : ""
    }
    ${
      isTailOpen && selectedTail
        ? `<div class="inline-tail">
            ${
              selectedTail.events.length > 0
                ? selectedTail.events
                    .slice(-10)
                    .map(
                      (ev) =>
                        `<div class="tail-row">
                          <span class="tail-ts">${escapeHtml(ev.ts ? relAge(ev.ts) : "")}</span>
                          <span class="tail-kind">${escapeHtml(ev.kind ?? "event")}</span>
                          <span class="tail-msg">${escapeHtml(ev.summary ?? "")}</span>
                        </div>`,
                    )
                    .join("")
                : `<div class="muted-dim">${escapeHtml(selectedTail.summary || "No recent tail events.")}</div>`
            }
          </div>`
        : ""
    }
  `;
}

function renderInspectorPane(
  allFlights: FlightItem[],
  shows: ShowItem[],
  canOpenLinks: boolean,
  canContext: boolean,
  canMessage: boolean,
): string {
  let target = inspectorTarget;
  if (target?.kind === "flight" && !allFlights.some((f) => f.id === target?.id)) target = null;
  if (target?.kind === "show" && !shows.some((s) => s.id === target?.id)) target = null;

  if (!target) {
    if (activeTab === "artifacts" && shows[0]) {
      target = { kind: "show", id: shows[0].id };
    } else if (allFlights[0]) {
      target = { kind: "flight", id: allFlights[0].id };
    } else if (shows[0]) {
      target = { kind: "show", id: shows[0].id };
    }
  }

  if (!target) {
    return `<div class="empty">Select a flight or preview to inspect details.</div>`;
  }

  if (target.kind === "show") {
    const idx = shows.findIndex((s) => s.id === target!.id);
    if (idx >= 0) return renderShowDetailContent(shows[idx], idx, canOpenLinks, canContext, true);
  }

  const origIdx = allFlights.findIndex((f) => f.id === target!.id);
  if (origIdx >= 0) {
    return renderFlightDetailContent(allFlights[origIdx], origIdx, canOpenLinks, canMessage, true);
  }

  return `<div class="empty">Select a flight or preview to inspect details.</div>`;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const shows = payload.shows ?? [];
  const allFlights = payload.flights ?? [];
  const liveCount = allFlights.filter((f) => !f.terminal).length;
  const failedCount = allFlights.filter((f) => stateTone(f.phase || f.state) === "err").length;
  const visibleFlights =
    flightFilter === "live"
      ? allFlights.filter((f) => !f.terminal)
      : flightFilter === "failed"
        ? allFlights.filter((f) => stateTone(f.phase || f.state) === "err")
        : allFlights;

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canOpenLinks = Boolean(caps?.openLinks);
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);

  const radarSessions: Array<Record<string, any>> = Array.isArray(radarData?.sessions) ? radarData.sessions : [];
  const radarWorking = radarSessions.filter((s) => /work|run|active/.test(String(s.state || s.activity || s.status || ""))).length;
  const roomsCount = Array.isArray(roomsData?.messages) ? roomsData.messages.length : 0;
  const openDecisions = decisionsData?.length ?? 0;
  const dsk = desktopData?.driveStatus as Record<string, any> | undefined;
  const desktopLeaseActive = Boolean(dsk?.active || dsk?.activeLease || (Array.isArray(dsk?.leases) && dsk.leases.some((l: any) => l?.active || l?.state === "active")));
  const tabButton = (key: typeof activeTab, label: string, count?: number, status?: "run" | "warn") => {
    const on = activeTab === key;
    return `<button class="tab ${on ? "active" : ""}" data-tab="${key}" type="button" role="tab" aria-selected="${on}" tabindex="${on ? 0 : -1}">${status ? `<span class="tab-dot tab-dot-${status}"></span>` : ""}${label}${count !== undefined ? ` <span class="tab-num${status === "warn" ? " tab-num-hot" : ""}">${count}</span>` : ""}</button>`;
  };

  const showArtifactsSection = activeTab === "all" || activeTab === "artifacts";
  const showFlightsSection = activeTab === "all" || activeTab === "flights";
  const flightsToRender = activeTab === "all" ? visibleFlights.slice(0, 8) : visibleFlights;
  const selectedFlightId = inspectorTarget?.kind === "flight" ? inspectorTarget.id : expandedFlightId ?? allFlights[0]?.id ?? null;
  const selectedShowId = inspectorTarget?.kind === "show" ? inspectorTarget.id : expandedShowId;

  root.innerHTML = `
    <div class="cp-shell">
      <div class="cp-sticky">
        <header class="topbar">
          <div class="brand">
            ${scoutMark()}
            <span class="title">Scout</span>
            <span class="brand-sep" aria-hidden="true"></span>
            ${
              liveCount > 0
                ? `<span class="state-cell tone-run">${dot("run", true)}<span>${liveCount} live</span></span>`
                : openDecisions > 0
                  ? `<span class="state-cell tone-warn">${dot("warn")}<span>${openDecisions} waiting on you</span></span>`
                  : `<span class="state-cell tone-muted">${dot("muted")}<span>Quiet</span></span>`
            }
          </div>
          <button class="btn btn-ghost btn-icon-only btn-refresh${loading ? " btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh"${loading ? ' aria-busy="true"' : ""}>${iconRefresh(refreshSpinning)}</button>
        </header>

        <nav class="tabbar" aria-label="Scout sections">
          <div class="tabs" role="tablist">
            ${tabButton("all", "Overview")}
            ${tabButton("radar", "Radar", radarSessions.length || undefined, radarWorking > 0 ? "run" : undefined)}
            ${tabButton("flights", "Flights", allFlights.length, liveCount > 0 ? "run" : undefined)}
            ${tabButton("rooms", "Rooms", roomsCount || undefined)}
            ${tabButton("decisions", "Decisions", openDecisions || undefined, openDecisions > 0 ? "warn" : undefined)}
            ${tabButton("artifacts", "Previews", shows.length)}
            ${tabButton("desktop", "Desktop", undefined, desktopLeaseActive ? "run" : undefined)}
          </div>
          ${
            showFlightsSection
              ? `<div class="subfilters" aria-label="Flight filter">
                  <button class="subfilter ${flightFilter === "all" ? "active" : ""}" data-filter="all" type="button">All</button>
                  <button class="subfilter ${flightFilter === "live" ? "active" : ""}" data-filter="live" type="button">Live${liveCount > 0 ? ` (${liveCount})` : ""}</button>
                  <button class="subfilter ${flightFilter === "failed" ? "active" : ""}" data-filter="failed" type="button">Failed${failedCount > 0 ? ` (${failedCount})` : ""}</button>
                </div>`
              : ""
          }
        </nav>
      </div>

      <div class="cp-split">
        <main class="cp-ledger">
          <div class="cp-ledger-inner">
            ${
              statusBanner
                ? `<div class="info-strip">
                    <span>${escapeHtml(statusBanner)}</span>
                    <button class="btn btn-ghost btn-icon-only" id="btn-dismiss-banner" type="button" title="Dismiss" aria-label="Dismiss">${iconClose()}</button>
                  </div>`
                : ""
            }

            ${renderPreviewDrawer(canContext)}

            ${
              activeTab === "all"
                ? `<div class="cp-metrics" aria-label="Control Plane summary">
                    <button class="cp-metric" data-jump-tab="flights" data-jump-filter="${liveCount > 0 ? "live" : "all"}" type="button">
                      <span class="cp-metric-k">${dot(liveCount > 0 ? "run" : "muted", liveCount > 0)}Live flights</span>
                      <span class="cp-metric-v${liveCount > 0 ? " cp-metric-v-hot" : ""}">${liveCount}</span>
                      <span class="cp-metric-sub">${allFlights.length} recent${failedCount > 0 ? ` · ${failedCount} failed` : ""}</span>
                    </button>
                    <button class="cp-metric" data-jump-tab="decisions" type="button">
                      <span class="cp-metric-k">${dot(openDecisions > 0 ? "warn" : "muted")}Decisions</span>
                      <span class="cp-metric-v${openDecisions > 0 ? " cp-metric-v-hot" : ""}">${openDecisions}</span>
                      <span class="cp-metric-sub">${openDecisions > 0 ? "Waiting on you" : "All clear"}</span>
                    </button>
                    <button class="cp-metric" data-jump-tab="rooms" type="button">
                      <span class="cp-metric-k">${dot(roomsCount > 0 ? "ok" : "muted")}Rooms</span>
                      <span class="cp-metric-v">${roomsCount}</span>
                      <span class="cp-metric-sub">${roomsCount > 0 ? "Inbox messages" : "Quiet"}</span>
                    </button>
                    <button class="cp-metric" data-jump-tab="radar" type="button">
                      <span class="cp-metric-k">${dot(radarWorking > 0 ? "run" : "muted", radarWorking > 0)}Radar</span>
                      <span class="cp-metric-v">${radarSessions.length}</span>
                      <span class="cp-metric-sub">${radarWorking > 0 ? `${radarWorking} working` : "Observed sessions"}</span>
                    </button>
                  </div>`
                : ""
            }

            ${activeTab === "radar" ? renderRadarTab(canContext, canMessage) : ""}
            ${activeTab === "rooms" ? renderRoomsTab(canContext) : ""}
            ${activeTab === "decisions" ? renderDecisionsTab(canContext, canMessage) : ""}
            ${activeTab === "desktop" ? renderDesktopTab() : ""}

            ${
              showArtifactsSection && activeTab === "all" && shows.length > 0
                ? `<section class="section">
                    <div class="cp-sec-head">
                      <span>Previews</span>
                      ${shows.length > 3 ? `<button class="cp-sec-link" data-jump-tab="artifacts" type="button">All ${shows.length} →</button>` : ""}
                    </div>
                    <div class="cp-preview-strip">
                      ${shows
                        .slice(0, 6)
                        .map((item) => {
                          const meta = displayShowMeta(item);
                          const paths = item.paths ?? [];
                          const isSelected = selectedShowId === item.id;
                          return `
                            <button class="cp-preview-chip ${isSelected ? "selected" : ""}" data-toggle-show="${escapeHtml(item.id)}" type="button">
                              <span class="cp-preview-chip-title" title="${escapeHtml(meta.primary)}">${escapeHtml(meta.primary)}</span>
                              <span class="cp-row-meta" style="padding-left:0;">
                                <span class="mono">${paths.length > 0 ? escapeHtml(basename(paths[0])) : escapeHtml(meta.shortId)}</span>
                                <span>${escapeHtml(relAge(item.createdAt))}</span>
                              </span>
                            </button>
                          `;
                        })
                        .join("")}
                    </div>
                  </section>`
                : ""
            }

            ${
              showArtifactsSection && activeTab === "artifacts"
                ? `<section class="section">
                    ${
                      shows.length === 0
                        ? `<div class="empty">No previews yet. Run <code>scout show &lt;file&gt;</code> to publish one.</div>`
                        : `<div class="ledger-rule"></div>
                          ${shows
                            .map((item, idx) => {
                              const meta = displayShowMeta(item);
                              const isOpen = expandedShowId === item.id;
                              const isSelected = selectedShowId === item.id;
                              const paths = item.paths ?? [];
                              return `
                                <div class="ledger-row ledger-row-shows ${isSelected ? "selected" : ""}" data-toggle-show="${escapeHtml(item.id)}">
                                  <div class="cell-primary">
                                    <span class="chev">${isOpen ? "▾" : "▸"}</span>
                                    <span class="row-label" title="${escapeHtml(meta.primary)}">${escapeHtml(meta.primary)}</span>
                                  </div>
                                  <span class="row-id-tag cell-trunc">${paths.length > 0 ? escapeHtml(basename(paths[0])) : escapeHtml(meta.shortId)}</span>
                                  <span class="muted-dim col-r">${escapeHtml(relAge(item.createdAt))}</span>
                                </div>
                                ${isOpen ? `<div class="inspector cp-inline-only">${renderShowDetailContent(item, idx, canOpenLinks, canContext, false)}</div>` : ""}`;
                            })
                            .join("")}`
                    }
                  </section>`
                : ""
            }

            ${
              showFlightsSection
                ? `<section class="section">
                    ${
                      activeTab === "all" || flightFilter !== "all"
                        ? `<div class="cp-sec-head">
                            <span>${activeTab === "all" ? "Recent Flights" : "Flights"}</span>
                            ${
                              activeTab === "all" && visibleFlights.length > flightsToRender.length
                                ? `<button class="cp-sec-link" data-jump-tab="flights" type="button">All ${visibleFlights.length} →</button>`
                                : flightFilter !== "all"
                                  ? `<span class="muted-dim">${visibleFlights.length} of ${allFlights.length}</span>`
                                  : ""
                            }
                          </div>`
                        : ""
                    }
                    ${
                      flightsToRender.length === 0
                        ? `<div class="empty">${flightFilter === "all" ? "No recent flights on this broker." : `No ${flightFilter} flights right now.`}</div>`
                        : `<div class="ledger-rule"></div>
                          ${flightsToRender
                            .map((f) => {
                              const origIdx = allFlights.indexOf(f);
                              const phase = f.phase || f.state;
                              const tone = stateTone(phase);
                              const label = stateLabel(phase);
                              const isOpen = expandedFlightId === f.id;
                              const isSelected = selectedFlightId === f.id;
                              const dur = formatDurationMs(f.durationMs);
                              const isCancelled = tone === "muted";
                              const headline = flightHeadline(f);
                              const excerpt = flightExcerpt(f, headline, isCancelled);
                              const agentName = shortAgentLabel(f.targetAgentId || f.id);
                              const files = f.files ?? [];
                              return `
                                <div class="cp-row ${isCancelled ? "cp-row-cancelled" : ""} ${isSelected ? "selected" : ""}" data-toggle-flight="${escapeHtml(f.id)}">
                                  <div class="cp-row-top">
                                    ${dot(tone, tone === "run")}
                                    <span class="cp-row-title" title="${escapeHtml(headline)}">${inlineCode(headline)}</span>
                                    <span class="cp-row-times">
                                      <span>${escapeHtml(dur)}</span>
                                      <span>${escapeHtml(relAge(f.completedAt ?? f.startedAt))}</span>
                                    </span>
                                  </div>
                                  ${
                                    excerpt.text
                                      ? `<div class="cp-row-excerpt ${excerpt.isError ? "cp-row-excerpt-err" : ""}">${inlineCode(excerpt.text.slice(0, 220))}</div>`
                                      : ""
                                  }
                                  <div class="cp-row-meta">
                                    <span class="state-cell tone-${tone}">${escapeHtml(label)}</span>
                                    ${agentName.toLowerCase() !== headline.toLowerCase() ? `<span class="mono">${escapeHtml(agentName)}</span>` : ""}
                                    ${harnessTag(f.harness)}
                                    ${f.host ? hostTag(f.host) : ""}
                                    ${f.project ? `<span class="meta-tag">${escapeHtml(f.project)}</span>` : ""}
                                    ${files.length > 0 ? `<span class="mono">${files.length} file${files.length === 1 ? "" : "s"}</span>` : ""}
                                  </div>
                                </div>
                                ${isOpen ? `<div class="inspector cp-inline-only">${renderFlightDetailContent(f, origIdx, canOpenLinks, canMessage, false)}</div>` : ""}`;
                            })
                            .join("")}`
                    }
                  </section>`
                : ""
            }
          </div>
        </main>

        <aside class="cp-inspector-pane" aria-label="Inspector">
          ${renderInspectorPane(allFlights, shows, canOpenLinks, canContext, canMessage)}
        </aside>
      </div>
    </div>
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => void refreshActive());
  document.getElementById("btn-dismiss-banner")?.addEventListener("click", () => {
    statusBanner = null;
    render();
  });
  document.getElementById("btn-preview-close")?.addEventListener("click", () => {
    activePreview = null;
    render();
  });
  document.getElementById("btn-preview-tab")?.addEventListener("click", () => {
    if (activePreview?.path) openFileInTab(activePreview.path);
  });
  document.getElementById("btn-preview-attach")?.addEventListener("click", () => {
    if (activePreview?.path) attachText(`Scout file: ${activePreview.path}`);
  });

  for (const tabBtn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-tab]"))) {
    tabBtn.addEventListener("click", () => {
      activeTab = tabBtn.dataset.tab as typeof activeTab;
      render();
      if (activeTab === "radar" && !radarData) void loadRadarTab();
      if (activeTab === "rooms" && !roomsData) void loadRoomsTab();
      if (activeTab === "decisions" && !decisionsData) void loadDecisionsTab();
      if (activeTab === "desktop" && !desktopData) void loadDesktopTab();
      document.querySelector<HTMLButtonElement>(".tab.active")?.focus({ preventScroll: true });
    });
    tabBtn.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      const all = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-tab]"));
      const i = all.indexOf(tabBtn);
      all[(i + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length]?.click();
    });
  }
  // Keep the active tab visible in a narrow aux pane without scrolling the host frame.
  const rail = document.querySelector<HTMLElement>(".tabs");
  const activeTabEl = rail?.querySelector<HTMLElement>(".tab.active");
  if (rail && activeTabEl) {
    const left = activeTabEl.offsetLeft - rail.offsetLeft;
    if (left < rail.scrollLeft) rail.scrollLeft = left - 8;
    else if (left + activeTabEl.offsetWidth > rail.scrollLeft + rail.clientWidth - 18) rail.scrollLeft = left + activeTabEl.offsetWidth - rail.clientWidth + 26;
  }

  for (const row of Array.from(document.querySelectorAll<HTMLElement>("[data-panel-peek]"))) {
    row.addEventListener("click", () => {
      const ref = row.dataset.panelPeek ?? "";
      if (!ref) return;
      if (expandedRadarRef === ref) {
        expandedRadarRef = null;
        render();
        return;
      }
      expandedRadarRef = ref;
      render();
      if (!radarBriefs.has(ref)) {
        void app
          .callServerTool({ name: "scout_session_peek", arguments: { ref } })
          .then((res) => {
            const sc = (res as any)?.structuredContent;
            if (sc && typeof sc === "object") {
              radarBriefs.set(ref, sc);
              render();
            }
          })
          .catch(() => {});
      }
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-attach-radar]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ref = btn.dataset.attachRadar ?? "";
      const brief = radarBriefs.get(ref);
      attachText(`Scout session ${ref}${brief ? `:\n${JSON.stringify(brief, null, 2)}` : ""}`);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-ask-radar]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ref = btn.dataset.askRadar ?? "";
      void app.sendMessage({ role: "user", content: [{ type: "text", text: `Inspect and follow up on Scout session ${ref}.` }] }).catch(() => {});
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-pull-room-msg]"))) {
    btn.addEventListener("click", () => {
      const list: Array<Record<string, any>> = Array.isArray(roomsData?.messages) && roomsData.messages.length > 0 ? roomsData.messages : (roomsData?.sharedMessages ?? []);
      const msg = list.slice(-16)[Number(btn.dataset.pullRoomMsg)];
      if (!msg) return;
      attachText(`Scout message from ${msg.senderId || msg.author || "agent"}:\n${msg.body || msg.text || ""}`);
    });
  }

  const roomInput = document.getElementById("panel-room-input") as HTMLInputElement | null;
  roomInput?.addEventListener("input", () => {
    roomsDraft = roomInput.value;
  });
  document.getElementById("panel-room-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const body = roomsDraft.trim();
    if (!body) return;
    const channel = String(roomsData?.channel || "shared");
    roomsDraft = "";
    render();
    void app
      .callServerTool({ name: "scout_rooms_reply", arguments: { channel, body } })
      .then(() => {
        statusBanner = `Posted to #${channel}.`;
        void loadRoomsTab();
      })
      .catch(() => {
        statusBanner = "Could not post message.";
        render();
      });
  });

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-attach-dec]"))) {
    btn.addEventListener("click", () => {
      const dec = decisionsData?.[Number(btn.dataset.attachDec)];
      if (dec) attachText(`Scout decision:\n${JSON.stringify(dec, null, 2)}`);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-answer-dec]"))) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.answerDec ?? "";
      const val = btn.dataset.answerVal ?? "";
      void app.sendMessage({ role: "user", content: [{ type: "text", text: `Answer Scout decision ${id}: ${val}` }] }).catch(() => {});
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-vp-ctrl]"))) {
    btn.addEventListener("click", () => {
      const action = btn.dataset.vpCtrl as "pip" | "release" | "undo_wm";
      void app
        .callServerTool({ name: "scout_viewport_control", arguments: { action } })
        .then((res) => {
          statusBanner = String((res as any)?.structuredContent?.detail ?? `Ran ${action}.`);
          void loadDesktopTab();
        })
        .catch(() => {
          statusBanner = `Action ${action} failed.`;
          render();
        });
    });
  }

  for (const jumpBtn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-jump-tab]"))) {
    jumpBtn.addEventListener("click", () => {
      const targetTab = jumpBtn.dataset.jumpTab as typeof activeTab | undefined;
      const targetFilter = jumpBtn.dataset.jumpFilter as typeof flightFilter | undefined;
      if (targetFilter) flightFilter = targetFilter;
      if (targetTab) {
        activeTab = targetTab;
        render();
        if (activeTab === "radar" && !radarData) void loadRadarTab();
        if (activeTab === "rooms" && !roomsData) void loadRoomsTab();
        if (activeTab === "decisions" && !decisionsData) void loadDecisionsTab();
        if (activeTab === "desktop" && !desktopData) void loadDesktopTab();
      }
    });
  }

  for (const filterBtn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-filter]"))) {
    filterBtn.addEventListener("click", () => {
      flightFilter = filterBtn.dataset.filter as typeof flightFilter;
      render();
    });
  }

  for (const rowEl of Array.from(document.querySelectorAll<HTMLElement>("[data-toggle-show]"))) {
    rowEl.addEventListener("click", () => {
      const id = rowEl.dataset.toggleShow ?? null;
      if (!id) return;
      expandedShowId = expandedShowId === id ? null : id;
      inspectorTarget = { kind: "show", id };
      render();
    });
  }

  for (const rowEl of Array.from(document.querySelectorAll<HTMLElement>("[data-toggle-flight]"))) {
    rowEl.addEventListener("click", () => {
      const id = rowEl.dataset.toggleFlight ?? null;
      if (!id) return;
      expandedFlightId = expandedFlightId === id ? null : id;
      inspectorTarget = { kind: "flight", id };
      render();
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-preview-show]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const [sIdx, pIdx] = (btn.dataset.previewShow ?? "").split(":").map(Number);
      const path = shows[sIdx]?.paths?.[pIdx];
      if (path) void openPreview(path);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-preview-flight]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const [fIdx, pIdx] = (btn.dataset.previewFlight ?? "").split(":").map(Number);
      const path = allFlights[fIdx]?.files?.[pIdx];
      if (path) void openPreview(path);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-open-url]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const url = btn.dataset.openUrl;
      if (url) void app.openLink({ url });
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-follow-flight]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fid = btn.dataset.followFlight ?? null;
      openFollowFlightId = openFollowFlightId === fid ? null : fid;
      render();
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-browser-url]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const url = btn.dataset.browserUrl;
      if (!url) return;
      statusBanner = "Opening task details in Antigravity's in-app browser…";
      render();
      void app
        .sendMessage({
          role: "user",
          content: [{ type: "text", text: `Open ${url} in the in-app browser.` }],
        })
        .catch(() => {});
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-reload-follow]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      followFrameNonce += 1;
      render();
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-close-follow]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openFollowFlightId = null;
      render();
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-attach-show]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = shows[Number(btn.dataset.attachShow)];
      if (!item) return;
      attachText(`Scout artifact: ${item.title ?? item.id}${item.paths?.length ? ` (${item.paths.join(", ")})` : ""}${item.url ? ` — ${item.url}` : ""}`);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-tail-flight]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fid = btn.dataset.tailFlight;
      if (!fid) return;
      if (selectedTail?.flightId === fid) {
        selectedTail = null;
        render();
      } else {
        void inspectFlightTail(fid);
      }
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-cancel-flight]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fid = btn.dataset.cancelFlight;
      if (fid) void cancelFlight(fid);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-continue-flight]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fid = btn.dataset.continueFlight;
      const flight = allFlights.find((f) => f.id === fid);
      if (!fid || !flight) return;
      const text = flight.terminal
        ? `Continue Scout flight ${fid} (continue="${fid}"):`
        : `Check status and follow up on Scout flight ${fid} (ref="${fid}").`;
      void app.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => {});
    });
  }
}

app.ontoolresult = (result) => {
  const sc = ((result as any)?.structuredContent ?? {}) as ArtifactsPayload;
  if (Array.isArray(sc.shows) || Array.isArray(sc.flights)) {
    payload = {
      generatedAt: sc.generatedAt ?? Date.now(),
      counts: sc.counts,
      shows: Array.isArray(sc.shows) ? sc.shows : [],
      flights: Array.isArray(sc.flights) ? sc.flights : [],
    };
    lastPayloadSignature = payloadSignature(payload);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

const TAB_ORDER: ControlPlaneTab[] = ["all", "radar", "flights", "rooms", "decisions", "artifacts", "desktop"];

function bindKeyboardShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (e.key >= "1" && e.key <= "7") {
      const next = TAB_ORDER[Number(e.key) - 1];
      if (next && next !== activeTab) {
        e.preventDefault();
        activeTab = next;
        render();
        if (next === "radar" && !radarData) void loadRadarTab();
        if (next === "rooms" && !roomsData) void loadRoomsTab();
        if (next === "decisions" && !decisionsData) void loadDecisionsTab();
        if (next === "desktop" && !desktopData) void loadDesktopTab();
      }
      return;
    }

    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (activeTab === "all" || activeTab === "flights")) {
      const allFlights = payload.flights ?? [];
      const list =
        flightFilter === "live"
          ? allFlights.filter((f) => !f.terminal)
          : flightFilter === "failed"
            ? allFlights.filter((f) => stateTone(f.phase || f.state) === "err")
            : allFlights;
      const scoped = activeTab === "all" ? list.slice(0, 8) : list;
      if (scoped.length === 0) return;
      e.preventDefault();
      const curId = inspectorTarget?.kind === "flight" ? inspectorTarget.id : expandedFlightId ?? scoped[0]?.id;
      const curIdx = Math.max(0, scoped.findIndex((f) => f.id === curId));
      const nextIdx = e.key === "ArrowDown" ? Math.min(scoped.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
      const nextFlight = scoped[nextIdx];
      if (nextFlight) {
        inspectorTarget = { kind: "flight", id: nextFlight.id };
        render();
      }
    }
  });
}

async function boot() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  bindKeyboardShortcuts();
  render();
  if ((payload.shows?.length ?? 0) === 0 && (payload.flights?.length ?? 0) === 0) {
    void refresh();
  }
  void Promise.allSettled([loadRadarTab(), loadRoomsTab(), loadDecisionsTab(), loadDesktopTab()]);
}

void boot();

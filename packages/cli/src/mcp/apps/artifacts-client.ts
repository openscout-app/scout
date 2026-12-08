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
type InspectorTarget = { kind: "flight"; id: string } | { kind: "show"; id: string } | null;
type RouteEntry = { tab: ControlPlaneTab; target: InspectorTarget; label: string };

let payload: ArtifactsPayload = { shows: [], flights: [] };
let activeTab: ControlPlaneTab = "all";
let flightFilter: "all" | "live" | "failed" = "all";
let scopeHost = "all";
let railCollapsed = true;
let destMenuOpen = false;
let paletteOpen = false;
let paletteQuery = "";
let paletteIndex = 0;
let launchQuery = "";
let launchIndex = 0;
let launchIntroPlayed = false;
let launchIntroTimer: number | null = null;
let routeStack: RouteEntry[] = [{ tab: "all", target: null, label: "Scout MCP" }];
let loading = false;
let refreshSpinning = false;
let refreshSpinFallbackTimer: number | null = null;
let lastPayloadSignature = "";
let expandedFlightId: string | null = null;
let expandedShowId: string | null = null;
let inspectorTarget: InspectorTarget = null;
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

function renderFlightLinks(
  f: FlightItem,
  shows: ShowItem[],
  radarSessions: Array<Record<string, any>>,
  decisions: Array<Record<string, any>>,
): string {
  const rows: string[] = [];
  const agentNeedle = shortAgentLabel(f.targetAgentId || "").toLowerCase();
  const matchedDecision = decisions.find((d) => {
    const hay = `${d.id ?? ""} ${d.flightId ?? ""} ${d.agentId ?? ""} ${d.title ?? ""} ${d.card?.title ?? ""}`.toLowerCase();
    return (f.id && hay.includes(f.id.toLowerCase())) || (agentNeedle && hay.includes(agentNeedle));
  });
  if (matchedDecision) {
    const title = String(matchedDecision.card?.title || matchedDecision.title || matchedDecision.question || "Open decision");
    rows.push(`
      <button class="cp-link-row cp-link-row-hot" data-link-tab="decisions" type="button">
        <span class="cp-link-kind">${dot("warn")}Ask</span>
        <span class="cp-link-label">${escapeHtml(title)}</span>
        <span class="cp-link-sub">open</span>
        <span class="cp-link-go">›</span>
      </button>
    `);
  }

  const fFiles = new Set((f.files ?? []).map((p) => basename(p)));
  const matchedShow = shows.find((s) => (s.paths ?? []).some((p) => fFiles.has(basename(p))));
  if (matchedShow) {
    const meta = displayShowMeta(matchedShow);
    rows.push(`
      <button class="cp-link-row" data-link-show="${escapeHtml(matchedShow.id)}" type="button">
        <span class="cp-link-kind">Preview</span>
        <span class="cp-link-label">${escapeHtml(meta.primary)}</span>
        <span class="cp-link-sub">${escapeHtml(relAge(matchedShow.createdAt))}</span>
        <span class="cp-link-go">›</span>
      </button>
    `);
  }

  const matchedSession = radarSessions.find((s) => {
    const sAgent = shortAgentLabel(String(s.linkedAgentId || s.ref || "")).toLowerCase();
    return agentNeedle && sAgent && (sAgent === agentNeedle || sAgent.includes(agentNeedle) || agentNeedle.includes(sAgent));
  });
  if (matchedSession) {
    const ref = String(matchedSession.ref || matchedSession.id || matchedSession.sessionId || "");
    const label = String(matchedSession.headline || matchedSession.goal || matchedSession.linkedAgentId || ref);
    rows.push(`
      <button class="cp-link-row" data-link-radar="${escapeHtml(ref)}" type="button">
        <span class="cp-link-kind">Radar</span>
        <span class="cp-link-label">${escapeHtml(label)}</span>
        <span class="cp-link-sub">${escapeHtml(String(matchedSession.state || matchedSession.status || "session"))}</span>
        <span class="cp-link-go">›</span>
      </button>
    `);
  }

  if (f.host) {
    const active = scopeHost === f.host;
    rows.push(`
      <button class="cp-link-row" data-set-scope="${escapeHtml(active ? "all" : f.host)}" type="button">
        <span class="cp-link-kind">Host</span>
        <span class="cp-link-label">${escapeHtml(f.host)}</span>
        <span class="cp-link-sub">${active ? "clear scope" : "scope"}</span>
        <span class="cp-link-go">›</span>
      </button>
    `);
  }

  if (rows.length === 0) return "";
  return `
    <div class="cp-links">
      <span class="cp-insp-label" style="margin-bottom:4px;">Linked</span>
      ${rows.join("")}
    </div>
  `;
}

function renderShowLinks(item: ShowItem, allFlights: FlightItem[]): string {
  const showBases = new Set((item.paths ?? []).map((p) => basename(p)));
  const matchedFlight = allFlights.find((f) => (f.files ?? []).some((p) => showBases.has(basename(p))));
  if (!matchedFlight) return "";
  return `
    <div class="cp-links">
      <span class="cp-insp-label" style="margin-bottom:4px;">Linked</span>
      <button class="cp-link-row" data-link-flight="${escapeHtml(matchedFlight.id)}" type="button">
        <span class="cp-link-kind">Flight</span>
        <span class="cp-link-label">${escapeHtml(flightHeadline(matchedFlight))}</span>
        <span class="cp-link-sub">${escapeHtml(stateLabel(matchedFlight.phase || matchedFlight.state))}</span>
        <span class="cp-link-go">›</span>
      </button>
    </div>
  `;
}

function renderInspectorPane(
  allFlights: FlightItem[],
  scopedFlights: FlightItem[],
  shows: ShowItem[],
  radarSessions: Array<Record<string, any>>,
  decisions: Array<Record<string, any>>,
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
    } else if (scopedFlights[0]) {
      target = { kind: "flight", id: scopedFlights[0].id };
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
    if (idx >= 0) {
      return `${renderShowDetailContent(shows[idx], idx, canOpenLinks, canContext, true)}${renderShowLinks(shows[idx], allFlights)}`;
    }
  }

  const origIdx = allFlights.findIndex((f) => f.id === target!.id);
  if (origIdx >= 0) {
    return `${renderFlightDetailContent(allFlights[origIdx], origIdx, canOpenLinks, canMessage, true)}${renderFlightLinks(allFlights[origIdx], shows, radarSessions, decisions)}`;
  }

  return `<div class="empty">Select a flight or preview to inspect details.</div>`;
}

type NavItemDef = {
  tab: ControlPlaneTab;
  label: string;
  key: string;
  group: "now" | "work" | "surfaces";
  icon: string;
};

const NAV_ITEMS: NavItemDef[] = [
  {
    tab: "all",
    label: "Overview",
    key: "1",
    group: "now",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9" y="2.25" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9" y="9" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>`,
  },
  {
    tab: "decisions",
    label: "Decisions",
    key: "2",
    group: "now",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.25 13.75 12.75H2.25L8 2.25Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 6.25v3M8 11v.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>`,
  },
  {
    tab: "flights",
    label: "Flights",
    key: "3",
    group: "work",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 8h3l1.75-4 2 8 1.5-4h2.75" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  },
  {
    tab: "radar",
    label: "Radar",
    key: "4",
    group: "work",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="2.25" stroke="currentColor" stroke-width="1.2"/><path d="M8 8l3.8-3.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
  },
  {
    tab: "artifacts",
    label: "Previews",
    key: "5",
    group: "work",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.25" y="3" width="11.5" height="10" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M2.5 10.5l3-3 2.5 2.5 2-2 3.5 3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>`,
  },
  {
    tab: "rooms",
    label: "Rooms",
    key: "6",
    group: "surfaces",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.25A1.75 1.75 0 0 1 4.75 2.5h6.5A1.75 1.75 0 0 1 13 4.25v5.25a1.75 1.75 0 0 1-1.75 1.75H6.5L3.25 13.5V11.25H4.75A1.75 1.75 0 0 1 3 9.5V4.25Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`,
  },
  {
    tab: "desktop",
    label: "Desktop",
    key: "7",
    group: "surfaces",
    icon: `<svg class="cp-rail-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.75" width="12" height="8.5" rx="1.4" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 13.5h5M8 11.25v2.25" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`,
  },
];

function tabLabelFor(tab: ControlPlaneTab): string {
  if (tab === "all") return "Scout MCP";
  return NAV_ITEMS.find((n) => n.tab === tab)?.label ?? "Scout MCP";
}

function ensureTabHydrated(tab: ControlPlaneTab) {
  if (tab === "radar" && !radarData) void loadRadarTab();
  if (tab === "rooms" && !roomsData) void loadRoomsTab();
  if (tab === "decisions" && !decisionsData) void loadDecisionsTab();
  if (tab === "desktop" && !desktopData) void loadDesktopTab();
}

function navigateToSection(tab: ControlPlaneTab, push = false) {
  activeTab = tab;
  destMenuOpen = false;
  paletteOpen = false;
  const entry: RouteEntry = { tab, target: null, label: tabLabelFor(tab) };
  if (push) {
    routeStack = [...routeStack, entry];
  } else {
    routeStack = [entry];
  }
  ensureTabHydrated(tab);
  render();
}

function navigateToEntity(target: InspectorTarget, label: string, push = true, nextTab?: ControlPlaneTab) {
  if (nextTab) {
    activeTab = nextTab;
    ensureTabHydrated(nextTab);
  }
  inspectorTarget = target;
  if (target?.kind === "flight") expandedFlightId = target.id;
  if (target?.kind === "show") expandedShowId = target.id;
  destMenuOpen = false;
  paletteOpen = false;
  const entry: RouteEntry = { tab: activeTab, target, label };
  const top = routeStack[routeStack.length - 1];
  if (push && !(top?.target?.kind === target?.kind && top?.target?.id === target?.id && top?.tab === activeTab)) {
    routeStack = [...routeStack, entry];
  } else if (routeStack.length > 0) {
    routeStack = [...routeStack.slice(0, -1), entry];
  } else {
    routeStack = [entry];
  }
  render();
}

function popRoute(toIndex?: number) {
  if (routeStack.length <= 1) return;
  const nextLen = toIndex !== undefined ? Math.max(1, Math.min(routeStack.length, toIndex + 1)) : routeStack.length - 1;
  routeStack = routeStack.slice(0, nextLen);
  const top = routeStack[routeStack.length - 1]!;
  activeTab = top.tab;
  inspectorTarget = top.target;
  if (top.target?.kind === "flight") expandedFlightId = top.target.id;
  else if (top.target?.kind === "show") expandedShowId = top.target.id;
  ensureTabHydrated(activeTab);
  render();
}

type PaletteEntry = {
  id: string;
  group: string;
  label: string;
  hint: string;
  run: () => void;
};

function buildPaletteEntries(
  allFlights: FlightItem[],
  shows: ShowItem[],
  radarSessions: Array<Record<string, any>>,
  decisions: Array<Record<string, any>>,
  hosts: string[],
): PaletteEntry[] {
  const items: PaletteEntry[] = [];
  for (const nav of NAV_ITEMS) {
    items.push({
      id: `sec:${nav.tab}`,
      group: "Sections",
      label: nav.label,
      hint: `key ${nav.key}`,
      run: () => navigateToSection(nav.tab, false),
    });
  }
  for (const d of decisions.slice(0, 6)) {
    const title = String(d.card?.title || d.title || d.question || "Open decision");
    items.push({
      id: `dec:${d.id ?? title}`,
      group: "Decisions",
      label: title,
      hint: "open",
      run: () => navigateToSection("decisions", true),
    });
  }
  for (const f of allFlights.slice(0, 12)) {
    const headline = flightHeadline(f);
    items.push({
      id: `flt:${f.id}`,
      group: "Flights",
      label: headline,
      hint: `${stateLabel(f.phase || f.state)}${f.host ? ` · ${f.host}` : ""}`,
      run: () => navigateToEntity({ kind: "flight", id: f.id }, headline, true, "flights"),
    });
  }
  for (const s of shows.slice(0, 8)) {
    const meta = displayShowMeta(s);
    items.push({
      id: `show:${s.id}`,
      group: "Previews",
      label: meta.primary,
      hint: meta.shortId,
      run: () => navigateToEntity({ kind: "show", id: s.id }, meta.primary, true, "artifacts"),
    });
  }
  for (const s of radarSessions.slice(0, 8)) {
    const ref = String(s.ref || s.id || s.sessionId || "");
    const lbl = String(s.headline || s.goal || s.linkedAgentId || ref);
    items.push({
      id: `rad:${ref}`,
      group: "Radar",
      label: lbl,
      hint: String(s.machine || s.host || s.state || "session"),
      run: () => {
        expandedRadarRef = ref;
        navigateToSection("radar", true);
      },
    });
  }
  for (const h of hosts) {
    items.push({
      id: `host:${h}`,
      group: "Scope",
      label: `Scope to host ${h}`,
      hint: scopeHost === h ? "active" : "filter",
      run: () => {
        scopeHost = scopeHost === h ? "all" : h;
        paletteOpen = false;
        render();
      },
    });
  }
  if (scopeHost !== "all") {
    items.push({
      id: "host:all",
      group: "Scope",
      label: "Show all hosts",
      hint: "clear filter",
      run: () => {
        scopeHost = "all";
        paletteOpen = false;
        render();
      },
    });
  }
  for (const flt of ["all", "live", "failed"] as const) {
    items.push({
      id: `filter:${flt}`,
      group: "Flight filter",
      label: `Filter flights: ${flt}`,
      hint: flightFilter === flt ? "active" : "",
      run: () => {
        flightFilter = flt;
        navigateToSection("flights", false);
      },
    });
  }
  if (routeStack.length > 1) {
    items.push({
      id: "nav:back",
      group: "History",
      label: "Go back",
      hint: "⌘[",
      run: () => {
        paletteOpen = false;
        popRoute();
      },
    });
  }

  const q = paletteQuery.trim().toLowerCase();
  if (!q) return items.slice(0, 18);
  return items.filter((it) => `${it.label} ${it.hint} ${it.group}`.toLowerCase().includes(q)).slice(0, 18);
}

let currentPaletteEntries: PaletteEntry[] = [];

function renderPaletteListHtml(): string {
  if (currentPaletteEntries.length === 0) {
    return `<div class="empty" style="padding:14px 10px;">No matching sections, flights, or hosts.</div>`;
  }
  let html = "";
  let lastGroup = "";
  currentPaletteEntries.forEach((it, idx) => {
    if (it.group !== lastGroup) {
      lastGroup = it.group;
      html += `<div class="cp-pal-group">${escapeHtml(it.group)}</div>`;
    }
    html += `
      <button class="cp-pal-item ${idx === paletteIndex ? "active" : ""}" data-pal-idx="${idx}" type="button">
        <span class="cp-pal-title">${escapeHtml(it.label)}</span>
        ${it.hint ? `<span class="cp-pal-hint">${escapeHtml(it.hint)}</span>` : ""}
      </button>
    `;
  });
  return html;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const shows = payload.shows ?? [];
  const allFlights = payload.flights ?? [];
  const radarSessionsAll: Array<Record<string, any>> = Array.isArray(radarData?.sessions) ? radarData.sessions : [];
  const machines: Array<Record<string, any>> = Array.isArray(radarData?.machines) ? radarData.machines : [];

  const hostSet = new Set<string>();
  for (const f of allFlights) if (f.host) hostSet.add(f.host);
  for (const s of radarSessionsAll) {
    const h = String(s.machine || s.host || s.nodeId || "").trim();
    if (h) hostSet.add(h);
  }
  for (const m of machines) {
    const h = String(m.name || m.hostName || m.nodeId || "").trim();
    if (h) hostSet.add(h);
  }
  const hosts = Array.from(hostSet).sort();
  if (scopeHost !== "all" && !hosts.includes(scopeHost)) scopeHost = "all";

  const scopedFlights = scopeHost === "all" ? allFlights : allFlights.filter((f) => f.host === scopeHost);
  const radarSessions =
    scopeHost === "all"
      ? radarSessionsAll
      : radarSessionsAll.filter((s) => String(s.machine || s.host || s.nodeId || "").trim() === scopeHost);

  const liveFlights = scopedFlights.filter((f) => !f.terminal);
  const liveCount = liveFlights.length;
  const failedCount = scopedFlights.filter((f) => stateTone(f.phase || f.state) === "err").length;
  const visibleFlights =
    flightFilter === "live"
      ? liveFlights
      : flightFilter === "failed"
        ? scopedFlights.filter((f) => stateTone(f.phase || f.state) === "err")
        : scopedFlights;

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canOpenLinks = Boolean(caps?.openLinks);
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);

  const radarWorking = radarSessions.filter((s) => /work|run|active/.test(String(s.state || s.activity || s.status || ""))).length;
  const roomsInbox: Array<Record<string, any>> = Array.isArray(roomsData?.messages) ? roomsData.messages : [];
  const roomsShared: Array<Record<string, any>> = Array.isArray(roomsData?.sharedMessages) ? roomsData.sharedMessages : [];
  const roomsAll = roomsInbox.length > 0 ? roomsInbox : roomsShared;
  const roomsCount = roomsAll.length;
  const decisions = decisionsData ?? [];
  const openDecisions = decisions.length;
  const dsk = desktopData?.driveStatus as Record<string, any> | undefined;
  const desktopLease = dsk?.active ?? dsk?.activeLease ?? (Array.isArray(dsk?.leases) ? dsk.leases.find((l: any) => l?.active || l?.state === "active") : null);
  const desktopLeaseActive = Boolean(desktopLease);
  const desktopWindows: Array<Record<string, any>> = Array.isArray(desktopData?.windows) ? desktopData.windows : [];

  const badgeFor = (tab: ControlPlaneTab): { count?: number; hot?: boolean; live?: boolean } => {
    if (tab === "decisions") return { count: openDecisions || undefined, hot: openDecisions > 0 };
    if (tab === "flights") return { count: scopedFlights.length || undefined, live: liveCount > 0 };
    if (tab === "radar") return { count: radarSessions.length || undefined, live: radarWorking > 0 };
    if (tab === "artifacts") return { count: shows.length || undefined };
    if (tab === "rooms") return { count: roomsCount || undefined };
    if (tab === "desktop") return { live: desktopLeaseActive };
    return {};
  };

  const renderNavGroup = (group: "now" | "work" | "surfaces", heading: string) => {
    const groupItems = NAV_ITEMS.filter((it) => it.group === group);
    return `
      <div class="cp-rail-group">
        <div class="cp-rail-label"><span>${heading}</span></div>
        ${groupItems
          .map((it) => {
            const b = badgeFor(it.tab);
            const on = activeTab === it.tab;
            return `
              <button class="cp-rail-item ${on ? "active" : ""}" data-nav-tab="${it.tab}" type="button" title="${escapeHtml(it.label)} (${it.key})" aria-current="${on ? "page" : "false"}">
                ${it.icon}
                <span class="cp-rail-item-text">${escapeHtml(it.label)}</span>
                ${b.live ? dot("ok", true) : ""}
                ${b.count !== undefined ? `<span class="cp-rail-count${b.hot ? " cp-rail-count-hot" : ""}">${b.count}</span>` : ""}
                <span class="cp-rail-key">${it.key}</span>
                ${b.hot ? `<span class="cp-rail-pip cp-rail-pip-hot" aria-hidden="true"></span>` : b.live ? `<span class="cp-rail-pip cp-rail-pip-live" aria-hidden="true"></span>` : ""}
              </button>
            `;
          })
          .join("")}
      </div>
    `;
  };

  const isOverview = activeTab === "all";
  const primaryHost = scopeHost !== "all" ? scopeHost : hosts[0] ?? "local";
  const showArtifactsSection = activeTab === "artifacts";
  const showFlightsSection = activeTab === "flights";
  const flightsToRender = visibleFlights;
  const selectedFlightId = inspectorTarget?.kind === "flight" ? inspectorTarget.id : expandedFlightId ?? scopedFlights[0]?.id ?? null;
  const selectedShowId = inspectorTarget?.kind === "show" ? inspectorTarget.id : expandedShowId;

  const visibleCrumbs =
    routeStack.length <= 4
      ? routeStack.map((entry, idx) => ({ entry, idx, ellipsis: false }))
      : [
          { entry: routeStack[0]!, idx: 0, ellipsis: false },
          { entry: routeStack[0]!, idx: -1, ellipsis: true },
          ...routeStack.slice(-2).map((entry, offset) => ({ entry, idx: routeStack.length - 2 + offset, ellipsis: false })),
        ];

  if (paletteOpen) {
    currentPaletteEntries = buildPaletteEntries(allFlights, shows, radarSessionsAll, decisions, hosts);
    if (paletteIndex >= currentPaletteEntries.length) paletteIndex = Math.max(0, currentPaletteEntries.length - 1);
  }

  let launchMatches: PaletteEntry[] = [];
  if (isOverview && launchQuery.trim()) {
    const prevQ = paletteQuery;
    paletteQuery = launchQuery;
    launchMatches = buildPaletteEntries(allFlights, shows, radarSessionsAll, decisions, hosts).slice(0, 8);
    paletteQuery = prevQ;
    if (launchIndex >= launchMatches.length) launchIndex = Math.max(0, launchMatches.length - 1);
  }

  const renderLaunchResultsHtml = (entries: PaletteEntry[]): string => {
    if (entries.length === 0) {
      return `<div class="empty" style="padding:10px 8px;">No matches for “${escapeHtml(launchQuery.trim())}”.</div>`;
    }
    return entries
      .map(
        (it, idx) => `
          <button class="cp-pal-item ${idx === launchIndex ? "active" : ""}" data-launch-idx="${idx}" type="button">
            <span class="cp-pal-title">${escapeHtml(it.label)}</span>
            <span class="cp-pal-hint">${escapeHtml(it.hint || it.group)}</span>
          </button>
        `,
      )
      .join("");
  };

  const navIconFor = (tab: ControlPlaneTab) => NAV_ITEMS.find((n) => n.tab === tab)?.icon ?? "";

  type ShortcutDef = {
    tab: ControlPlaneTab;
    name: string;
    stat: string;
    primary: string;
    secondary: string;
    tone: "hot" | "live" | "err" | "normal" | "quiet";
  };

  // Flights contextual preview
  const latestFlight = liveFlights[0] ?? scopedFlights[0];
  const latestFailed = scopedFlights.find((f) => stateTone(f.phase || f.state) === "err");
  const flightsCard: ShortcutDef =
    liveCount > 0 && liveFlights[0]
      ? {
          tab: "flights",
          name: "Flights",
          stat: `${liveCount} live`,
          primary: flightHeadline(liveFlights[0]),
          secondary: [
            liveFlights[0].harness || shortAgentLabel(liveFlights[0].targetAgentId || liveFlights[0].id),
            formatDurationMs(liveFlights[0].durationMs),
            liveCount > 1 ? `+${liveCount - 1} more live` : liveFlights[0].host,
          ]
            .filter(Boolean)
            .join(" · "),
          tone: "live",
        }
      : failedCount > 0 && latestFailed && latestFailed === latestFlight
        ? {
            tab: "flights",
            name: "Flights",
            stat: `${failedCount} failed`,
            primary: flightHeadline(latestFailed),
            secondary: [
              shortAgentLabel(latestFailed.targetAgentId || latestFailed.id),
              relAge(latestFailed.completedAt ?? latestFailed.startedAt),
              `${scopedFlights.length} recent`,
            ]
              .filter(Boolean)
              .join(" · "),
            tone: "err",
          }
        : latestFlight
          ? {
              tab: "flights",
              name: "Flights",
              stat: `${scopedFlights.length} recent`,
              primary: flightHeadline(latestFlight),
              secondary: [
                latestFlight.harness || shortAgentLabel(latestFlight.targetAgentId || latestFlight.id),
                stateLabel(latestFlight.phase || latestFlight.state),
                relAge(latestFlight.completedAt ?? latestFlight.startedAt),
              ]
                .filter(Boolean)
                .join(" · "),
              tone: "normal",
            }
          : {
              tab: "flights",
              name: "Flights",
              stat: "Quiet",
              primary: "No recent flights",
              secondary: "Broker idle",
              tone: "quiet",
            };

  // Decisions contextual preview
  const firstDecision = decisions[0];
  const decisionsCard: ShortcutDef =
    openDecisions > 0 && firstDecision
      ? {
          tab: "decisions",
          name: "Decisions",
          stat: `${openDecisions} waiting`,
          primary: String(firstDecision.card?.title || firstDecision.title || firstDecision.question || "Needs your decision"),
          secondary: [
            openDecisions > 1 ? `+${openDecisions - 1} more waiting` : String(firstDecision.card?.kind || firstDecision.kind || "Needs input"),
            relAge(firstDecision.createdAt ?? firstDecision.ts),
          ]
            .filter((s) => s && s !== "—")
            .join(" · "),
          tone: "hot",
        }
      : {
          tab: "decisions",
          name: "Decisions",
          stat: decisionsLoading && !decisionsData ? "…" : "All clear",
          primary: decisionsLoading && !decisionsData ? "Checking asks…" : "Nothing waiting on you",
          secondary: "No pending approvals",
          tone: "quiet",
        };

  // Radar contextual preview
  const activeRadarSession =
    radarSessions.find((s) => /work|run|active/.test(String(s.state || s.activity || s.status || ""))) ?? radarSessions[0];
  const onlineHosts = machines
    .filter((m) => m.reachable !== false && m.online !== false && !m.reason)
    .map((m) => String(m.name || m.hostName || m.nodeId || ""))
    .filter(Boolean);
  const radarCard: ShortcutDef =
    radarWorking > 0 && activeRadarSession
      ? {
          tab: "radar",
          name: "Radar",
          stat: `${radarWorking} working`,
          primary: String(activeRadarSession.headline || activeRadarSession.goal || activeRadarSession.linkedAgentId || "Active session"),
          secondary: [
            String(activeRadarSession.machine || activeRadarSession.host || ""),
            activeRadarSession.branch ? String(activeRadarSession.branch) : "",
            `${radarSessions.length} seen`,
          ]
            .filter(Boolean)
            .join(" · "),
          tone: "live",
        }
      : activeRadarSession
        ? {
            tab: "radar",
            name: "Radar",
            stat: `${radarSessions.length} seen`,
            primary: String(activeRadarSession.headline || activeRadarSession.goal || activeRadarSession.linkedAgentId || "Observed session"),
            secondary: [
              String(activeRadarSession.machine || activeRadarSession.host || ""),
              relAge(activeRadarSession.updatedAt ?? activeRadarSession.lastActivityAt),
            ]
              .filter((s) => s && s !== "—")
              .join(" · "),
            tone: "normal",
          }
        : {
            tab: "radar",
            name: "Radar",
            stat: radarLoading && !radarData ? "…" : "Quiet",
            primary: radarLoading && !radarData ? "Scanning sessions…" : "No active sessions",
            secondary: onlineHosts.length > 0 ? `${onlineHosts.slice(0, 3).join(", ")} online` : "Mesh quiet",
            tone: "quiet",
          };

  // Previews contextual preview
  const latestShow = shows[0];
  const secondShow = shows[1];
  const previewsCard: ShortcutDef = latestShow
    ? (() => {
        const m1 = displayShowMeta(latestShow);
        const m2 = secondShow ? displayShowMeta(secondShow) : null;
        const firstFile = latestShow.paths?.[0] ? basename(latestShow.paths[0]) : m1.shortId;
        return {
          tab: "artifacts",
          name: "Previews",
          stat: `${shows.length} saved`,
          primary: m1.primary,
          secondary: m2 ? `${relAge(latestShow.createdAt)} · + ${m2.primary}` : `${firstFile} · ${relAge(latestShow.createdAt)}`,
          tone: "normal",
        };
      })()
    : {
        tab: "artifacts",
        name: "Previews",
        stat: "None",
        primary: "No saved previews",
        secondary: "Run scout show <file>",
        tone: "quiet",
      };

  // Rooms contextual preview
  const latestRoomMsg = roomsAll.length > 0 ? roomsAll[roomsAll.length - 1] : null;
  const roomsCard: ShortcutDef = latestRoomMsg
    ? (() => {
        const sender = shortAgentLabel(String(latestRoomMsg.senderId || latestRoomMsg.author || latestRoomMsg.from || "agent"));
        const body = String(latestRoomMsg.body || latestRoomMsg.text || latestRoomMsg.summary || "").replace(/\s+/g, " ").trim();
        const ch = String(latestRoomMsg.channel || roomsData?.channel || "shared");
        return {
          tab: "rooms",
          name: "Rooms",
          stat: `${roomsCount} msg${roomsCount === 1 ? "" : "s"}`,
          primary: body ? `${sender}: ${body}` : `Message from ${sender}`,
          secondary: [`#${ch}`, relAge(latestRoomMsg.createdAt ?? latestRoomMsg.ts)].filter((s) => s && s !== "—").join(" · "),
          tone: "normal",
        };
      })()
    : {
        tab: "rooms",
        name: "Rooms",
        stat: roomsLoading && !roomsData ? "…" : "Quiet",
        primary: roomsLoading && !roomsData ? "Loading rooms…" : "No recent messages",
        secondary: "Inbox & #shared quiet",
        tone: "quiet",
      };

  // Desktop contextual preview
  const uniqueApps = Array.from(
    new Set(desktopWindows.map((w) => String(w.app || "")).filter(Boolean)),
  ).slice(0, 3);
  const desktopCard: ShortcutDef = desktopLeaseActive
    ? {
        tab: "desktop",
        name: "Desktop",
        stat: "Active lease",
        primary: String(desktopLease?.task || desktopLease?.leaseId || "Scout Computer driving"),
        secondary: desktopWindows.length > 0 ? `${desktopWindows.length} visible windows` : "Lease active",
        tone: "live",
      }
    : desktopWindows.length > 0
      ? {
          tab: "desktop",
          name: "Desktop",
          stat: `${desktopWindows.length} win`,
          primary: uniqueApps.length > 0 ? uniqueApps.join(", ") : `${desktopWindows.length} visible windows`,
          secondary: desktopData?.status?.available ? "Scout Computer ready · idle" : "Window stage idle",
          tone: "quiet",
        }
      : {
          tab: "desktop",
          name: "Desktop",
          stat: desktopLoading && !desktopData ? "…" : "Idle",
          primary: desktopLoading && !desktopData ? "Checking desktop…" : "No active drive lease",
          secondary: desktopData?.status?.available ? "Scout Computer reachable" : "Window stage idle",
          tone: "quiet",
        };

  const shortcuts: ShortcutDef[] = [flightsCard, decisionsCard, radarCard, previewsCard, roomsCard, desktopCard];

  type InterestItem = {
    dotTone: string;
    live?: boolean;
    title: string;
    meta: string;
    age: string;
    actionAttr: string;
  };
  const interestItems: InterestItem[] = [];
  for (const d of decisions.slice(0, 2)) {
    const title = String(d.card?.title || d.title || d.question || "Open decision");
    interestItems.push({
      dotTone: "warn",
      title,
      meta: "Decision · open",
      age: relAge(d.createdAt ?? d.ts),
      actionAttr: `data-jump-tab="decisions"`,
    });
  }
  for (const f of liveFlights.slice(0, 2)) {
    interestItems.push({
      dotTone: "ok",
      live: true,
      title: flightHeadline(f),
      meta: `${f.harness || shortAgentLabel(f.targetAgentId || f.id)} · working`,
      age: formatDurationMs(f.durationMs),
      actionAttr: `data-open-flight="${escapeHtml(f.id)}"`,
    });
  }
  if (interestItems.length < 4) {
    const seenIds = new Set(liveFlights.map((f) => f.id));
    for (const f of scopedFlights) {
      if (interestItems.length >= 4) break;
      if (seenIds.has(f.id)) continue;
      const phase = f.phase || f.state;
      const tone = stateTone(phase);
      interestItems.push({
        dotTone: tone === "run" ? "ok" : tone,
        title: flightHeadline(f),
        meta: `${f.harness || shortAgentLabel(f.targetAgentId || f.id)} · ${stateLabel(phase)}`,
        age: relAge(f.completedAt ?? f.startedAt),
        actionAttr: `data-open-flight="${escapeHtml(f.id)}"`,
      });
    }
  }
  if (shows[0] && interestItems.length < 5) {
    const meta = displayShowMeta(shows[0]);
    interestItems.push({
      dotTone: "muted",
      title: meta.primary,
      meta: "Preview",
      age: relAge(shows[0].createdAt),
      actionAttr: `data-open-show="${escapeHtml(shows[0].id)}"`,
    });
  }

  const launchSubtitleParts: string[] = [];
  if (liveCount > 0) launchSubtitleParts.push(`${liveCount} live`);
  if (openDecisions > 0) launchSubtitleParts.push(`${openDecisions} waiting on you`);
  if (launchSubtitleParts.length === 0) launchSubtitleParts.push("Quiet");
  if (scopedFlights.length > 0) launchSubtitleParts.push(`${scopedFlights.length} recent flights`);
  if (shows.length > 0) launchSubtitleParts.push(`${shows.length} previews`);

  root.innerHTML = `
    <div class="cp-shell${railCollapsed ? " cp-rail-collapsed" : ""}">
      <aside class="cp-rail" aria-label="Scout MCP navigation">
        <div class="cp-rail-head">
          <div class="cp-rail-brand" title="Scout MCP">
            ${scoutMark()}
            <span class="cp-rail-brand-label">Scout MCP</span>
          </div>
          <button class="cp-rail-collapse" id="btn-rail-collapse" type="button" title="${railCollapsed ? "Expand navigation" : "Collapse navigation"}" aria-label="${railCollapsed ? "Expand navigation" : "Collapse navigation"}">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M6 2.5v11" stroke="currentColor" stroke-width="1.3"/></svg>
          </button>
        </div>

        ${
          hosts.length > 0
            ? `<div class="cp-rail-scope">
                <select id="cp-scope-select" aria-label="Filter by host">
                  <option value="all"${scopeHost === "all" ? " selected" : ""}>All hosts (${hosts.length})</option>
                  ${hosts.map((h) => `<option value="${escapeHtml(h)}"${scopeHost === h ? " selected" : ""}>${escapeHtml(h)}</option>`).join("")}
                </select>
              </div>`
            : ""
        }

        ${renderNavGroup("now", "Now")}
        ${renderNavGroup("work", "Work")}
        ${renderNavGroup("surfaces", "Surfaces")}

        <div class="cp-rail-group cp-rail-live-group">
          <div class="cp-rail-label">
            <span>Live now</span>
            ${liveCount > 0 ? `<span class="cp-rail-count">${liveCount}</span>` : ""}
          </div>
          ${
            liveFlights.length > 0
              ? liveFlights
                  .slice(0, 5)
                  .map((f) => {
                    const hl = flightHeadline(f);
                    const isSel = selectedFlightId === f.id;
                    return `
                      <button class="cp-rail-live ${isSel ? "active" : ""}" data-rail-flight="${escapeHtml(f.id)}" type="button" title="${escapeHtml(hl)}">
                        <span class="cp-rail-live-top">
                          ${dot("ok", true)}
                          <span class="cp-rail-live-title">${escapeHtml(hl)}</span>
                        </span>
                        <span class="cp-rail-live-meta">${escapeHtml(shortAgentLabel(f.targetAgentId || f.id))}${f.host ? ` · ${escapeHtml(f.host)}` : ""}</span>
                      </button>
                    `;
                  })
                  .join("")
              : `<div class="cp-rail-empty">Quiet — no live flights</div>`
          }
        </div>

        <div class="cp-rail-foot">
          <button class="cp-rail-jump" data-open-palette="1" type="button" title="Search & jump (⌘K or /)">
            <span class="cp-rail-jump-label">Search…</span>
            <kbd class="cp-kbd">⌘K</kbd>
          </button>
          <div class="cp-rail-status" title="Scout MCP · ${escapeHtml(primaryHost)}">
            ${dot(liveCount > 0 ? "ok" : "muted", liveCount > 0)}
            <span class="cp-rail-status-text">${escapeHtml(primaryHost)} · mcp</span>
          </div>
        </div>
      </aside>

      <div class="cp-frame-wrap">
        <div class="cp-sheet">
          <header class="cp-narrow-head">
            ${scoutMark()}
            <button class="cp-dest-btn" id="btn-dest-menu" type="button" aria-expanded="${destMenuOpen}">
              <span>${escapeHtml(tabLabelFor(activeTab))}</span>
              <span class="cp-dest-caret" aria-hidden="true">▾</span>
            </button>
            <div class="cp-narrow-right">
              ${
                openDecisions > 0
                  ? `<button class="cp-attn-pip" data-nav-tab="decisions" type="button" title="Open decisions">${dot("warn")}<span>${openDecisions}</span></button>`
                  : ""
              }
              <button class="cp-back-btn" data-open-palette="1" type="button" title="Search (⌘K)">⌘K</button>
            </div>
          </header>

          <div class="cp-trail-bar">
            ${
              routeStack.length > 1
                ? `<button class="cp-back-btn" id="btn-nav-back" type="button" title="Back (⌘[ or Esc)">← Back</button>`
                : ""
            }
            <nav class="cp-crumbs" aria-label="Breadcrumb">
              ${
                routeStack.length === 1 && isOverview
                  ? `<span class="cp-frame-title"><span>Scout</span><span class="cp-frame-badge">MCP</span></span>`
                  : visibleCrumbs
                      .map((c, i) => {
                        const isLast = i === visibleCrumbs.length - 1;
                        const sep = i > 0 ? `<span class="cp-crumb-sep" aria-hidden="true">/</span>` : "";
                        if (c.ellipsis) return `${sep}<span class="cp-crumb-sep">…</span>`;
                        if (isLast) return `${sep}<span class="cp-crumb cp-crumb-current">${escapeHtml(c.entry.label)}</span>`;
                        return `${sep}<button class="cp-crumb" data-crumb-idx="${c.idx}" type="button">${escapeHtml(c.entry.label)}</button>`;
                      })
                      .join("")
              }
            </nav>
            <div class="cp-trail-right">
              ${
                scopeHost !== "all"
                  ? `<button class="cp-scope-chip" data-set-scope="all" type="button" title="Clear host scope">${escapeHtml(scopeHost)} ×</button>`
                  : ""
              }
              ${
                activeTab === "flights"
                  ? `<div class="cp-filter-seg" aria-label="Flight filter">
                      <button class="${flightFilter === "all" ? "active" : ""}" data-filter="all" type="button">All</button>
                      <button class="${flightFilter === "live" ? "active" : ""}" data-filter="live" type="button">Live${liveCount > 0 ? ` (${liveCount})` : ""}</button>
                      <button class="${flightFilter === "failed" ? "active" : ""}" data-filter="failed" type="button">Failed${failedCount > 0 ? ` (${failedCount})` : ""}</button>
                    </div>`
                  : `<span class="state-cell ${liveCount > 0 ? "tone-ok" : openDecisions > 0 ? "tone-warn" : "tone-muted"}">${dot(liveCount > 0 ? "ok" : openDecisions > 0 ? "warn" : "muted", liveCount > 0)}<span>${liveCount > 0 ? `${liveCount} live` : openDecisions > 0 ? `${openDecisions} waiting` : "Quiet"}</span></span>`
              }
              <button class="btn btn-ghost btn-icon-only btn-refresh${loading ? " btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh"${loading ? ' aria-busy="true"' : ""}>${iconRefresh(refreshSpinning)}</button>
            </div>
          </div>

          <div class="cp-split${isOverview ? " cp-split-launchpad" : ""}">
            <main class="cp-ledger">
              ${
                isOverview
                  ? `<div class="cp-launchpad${launchIntroPlayed ? "" : " cp-launch-intro"}">
                      ${
                        statusBanner
                          ? `<div class="info-strip">
                              <span>${escapeHtml(statusBanner)}</span>
                              <button class="btn btn-ghost btn-icon-only" id="btn-dismiss-banner" type="button" title="Dismiss" aria-label="Dismiss">${iconClose()}</button>
                            </div>`
                          : ""
                      }
                      ${renderPreviewDrawer(canContext)}

                      <div class="cp-stage-atm">
                        <div class="cp-launch-head">
                          <div class="cp-reticle" title="Scout MCP">
                            ${scoutMark()}
                          </div>
                          <div class="cp-launch-sub">${escapeHtml(launchSubtitleParts.join(" · "))}</div>
                        </div>

                        <div class="cp-launch-search-wrap">
                          <div class="cp-launch-search">
                            <svg class="cp-launch-search-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" stroke-width="1.35"/><path d="M11 11l3 3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>
                            <input id="cp-launch-search" type="text" value="${escapeHtml(launchQuery)}" placeholder="Search flights, previews, sessions, rooms…" autocomplete="off" />
                            <kbd class="cp-kbd">⌘K</kbd>
                          </div>
                          <div class="cp-launch-results" id="cp-launch-results"${launchQuery.trim() ? "" : " hidden"}>${launchQuery.trim() ? renderLaunchResultsHtml(launchMatches) : ""}</div>
                        </div>
                      </div>

                      <section class="cp-matrix-wrap" aria-label="Scout MCP Destinations">
                        <span class="cp-cross cp-cross-tl" aria-hidden="true"></span>
                        <span class="cp-cross cp-cross-tr" aria-hidden="true"></span>
                        <span class="cp-cross cp-cross-bl" aria-hidden="true"></span>
                        <span class="cp-cross cp-cross-br" aria-hidden="true"></span>
                        <div class="cp-matrix">
                          ${(() => {
                            const barFlights = scopedFlights.slice(0, 24).reverse();
                            const maxDur = Math.max(1, ...barFlights.map((f) => f.durationMs ?? 15_000));
                            const barcodeHtml =
                              barFlights.length > 0
                                ? `<div class="cp-barcode" aria-hidden="true">${barFlights
                                    .map((f) => {
                                      const t = stateTone(f.phase || f.state);
                                      const cls =
                                        t === "run"
                                          ? "cp-bar cp-bar-live"
                                          : t === "err"
                                            ? "cp-bar cp-bar-err"
                                            : t === "muted"
                                              ? "cp-bar cp-bar-muted"
                                              : "cp-bar cp-bar-ok";
                                      const pct = Math.max(28, Math.min(100, Math.round(Math.sqrt((f.durationMs ?? 15_000) / maxDur) * 100)));
                                      return `<span class="${cls}" style="height:${pct}%" title="${escapeHtml(flightHeadline(f))}"></span>`;
                                    })
                                    .join("")}</div>`
                                : `<div class="cp-barcode" aria-hidden="true">${Array.from({ length: 16 }, () => `<span class="cp-bar cp-bar-muted" style="height:28%"></span>`).join("")}</div>`;

                            const wireframeFor = (item: ShowItem) => {
                              const p = (item.paths?.[0] ?? "").toLowerCase();
                              if (/\.(png|jpg|jpeg|webp|gif)$/.test(p)) {
                                return `<svg width="20" height="14" viewBox="0 0 20 14" fill="none" aria-hidden="true"><rect x="1" y="1" width="18" height="12" stroke="currentColor" stroke-width="1"/><path d="M2 11l4.5-4.5 3.5 3.5 2.5-2.5L18 11" stroke="currentColor" stroke-width="1"/></svg>`;
                              }
                              if (/\.(svg|mmd|atlas)$/.test(p) || /diagram|atlas|studio/i.test(item.title ?? "")) {
                                return `<svg width="22" height="14" viewBox="0 0 22 14" fill="none" aria-hidden="true"><rect x="1.5" y="4.5" width="5" height="5" stroke="currentColor" stroke-width="1"/><rect x="15.5" y="1.5" width="5" height="4" stroke="currentColor" stroke-width="1"/><rect x="15.5" y="8.5" width="5" height="4" stroke="currentColor" stroke-width="1"/><path d="M6.5 7h4.5M11 3.5h4.5M11 10.5h4.5M11 3.5v7" stroke="currentColor" stroke-width="1"/></svg>`;
                              }
                              return `<svg width="20" height="14" viewBox="0 0 20 14" fill="none" aria-hidden="true"><path d="M2 3h11M2 7h15M2 11h8" stroke="currentColor" stroke-width="1.1"/></svg>`;
                            };

                            const decCountPad = String(openDecisions).padStart(2, "0");
                            const meshChipHosts = (onlineHosts.length > 0 ? onlineHosts : hosts.length > 0 ? hosts : [primaryHost]).slice(0, 3);
                            const roomSender = latestRoomMsg
                              ? shortAgentLabel(String(latestRoomMsg.senderId || latestRoomMsg.author || latestRoomMsg.from || "agent"))
                              : "";

                            return `
                              <button class="cp-cell cp-cell-4${flightsCard.tone === "live" ? " cp-cell-live" : flightsCard.tone === "err" ? " cp-cell-err" : flightsCard.tone === "quiet" ? " cp-cell-quiet" : ""}" data-jump-tab="flights" type="button">
                                <span class="cp-cell-top">
                                  <span class="cp-cell-idx"><span>01 /</span><b>Flights</b></span>
                                  <span class="cp-cell-stat${flightsCard.tone === "live" ? " cp-cell-stat-live" : flightsCard.tone === "err" ? " cp-cell-stat-err" : ""}">${flightsCard.tone === "live" ? dot("ok", true) : flightsCard.tone === "err" ? dot("err") : ""}${escapeHtml(flightsCard.stat)}</span>
                                  <span class="cp-cell-go" aria-hidden="true">↗</span>
                                </span>
                                ${barcodeHtml}
                                <span class="cp-cell-body">
                                  <span class="cp-cell-primary" title="${escapeHtml(flightsCard.primary)}">${inlineCode(flightsCard.primary)}</span>
                                  <span class="cp-cell-secondary" title="${escapeHtml(flightsCard.secondary)}">${escapeHtml(flightsCard.secondary)}</span>
                                </span>
                              </button>

                              <button class="cp-cell cp-cell-2${decisionsCard.tone === "hot" ? " cp-cell-hot" : " cp-cell-quiet"}" data-jump-tab="decisions" type="button">
                                <span class="cp-cell-top">
                                  <span class="cp-cell-idx"><span>02 /</span><b>Decisions</b></span>
                                  <span class="cp-cell-go" aria-hidden="true">↗</span>
                                </span>
                                <span class="cp-big-row">
                                  <span class="cp-big-num${openDecisions > 0 ? " cp-big-num-hot" : ""}">${decCountPad}</span>
                                  <span class="cp-big-tag">${openDecisions > 0 ? "Action" : "Clear"}</span>
                                </span>
                                <span class="cp-cell-body">
                                  <span class="cp-cell-primary" title="${escapeHtml(decisionsCard.primary)}">${inlineCode(decisionsCard.primary)}</span>
                                  <span class="cp-cell-secondary" title="${escapeHtml(decisionsCard.secondary)}">${escapeHtml(decisionsCard.secondary)}</span>
                                </span>
                              </button>

                              <button class="cp-cell cp-cell-3${previewsCard.tone === "quiet" ? " cp-cell-quiet" : ""}" data-jump-tab="artifacts" type="button">
                                <span class="cp-cell-top">
                                  <span class="cp-cell-idx"><span>03 /</span><b>Previews</b></span>
                                  <span class="cp-cell-stat">${escapeHtml(previewsCard.stat)}</span>
                                  <span class="cp-cell-go" aria-hidden="true">↗</span>
                                </span>
                                ${
                                  shows.length > 0
                                    ? `<div class="cp-thumb-stack">
                                        ${shows
                                          .slice(0, 2)
                                          .map((item) => {
                                            const m = displayShowMeta(item);
                                            const fileTag = item.paths?.[0] ? basename(item.paths[0]) : m.shortId;
                                            return `
                                              <div class="cp-thumb-row">
                                                <span class="cp-wireframe">${wireframeFor(item)}</span>
                                                <span class="cp-cell-body" style="margin-top:0;">
                                                  <span class="cp-cell-primary" style="font-size:12px;" title="${escapeHtml(m.primary)}">${escapeHtml(m.primary)}</span>
                                                  <span class="cp-cell-secondary">${escapeHtml(fileTag)} · ${escapeHtml(relAge(item.createdAt))}</span>
                                                </span>
                                              </div>
                                            `;
                                          })
                                          .join("")}
                                      </div>`
                                    : `<span class="cp-cell-body">
                                        <span class="cp-cell-primary">${escapeHtml(previewsCard.primary)}</span>
                                        <span class="cp-cell-secondary">${escapeHtml(previewsCard.secondary)}</span>
                                      </span>`
                                }
                              </button>

                              <button class="cp-cell cp-cell-3${radarCard.tone === "live" ? " cp-cell-live" : radarCard.tone === "quiet" ? " cp-cell-quiet" : ""}" data-jump-tab="radar" type="button">
                                <span class="cp-cell-top">
                                  <span class="cp-cell-idx"><span>04 /</span><b>Radar</b></span>
                                  <span class="cp-cell-stat${radarCard.tone === "live" ? " cp-cell-stat-live" : ""}">${radarCard.tone === "live" ? dot("ok", true) : ""}${escapeHtml(radarCard.stat)}</span>
                                  <span class="cp-cell-go" aria-hidden="true">↗</span>
                                </span>
                                <div class="cp-node-strip">
                                  ${meshChipHosts
                                    .map(
                                      (h) =>
                                        `<span class="cp-node-chip">${dot(radarWorking > 0 ? "ok" : "muted", radarWorking > 0)}<span>${escapeHtml(h)}</span></span>`,
                                    )
                                    .join("")}
                                </div>
                                <span class="cp-cell-body">
                                  <span class="cp-cell-primary" title="${escapeHtml(radarCard.primary)}">${inlineCode(radarCard.primary)}</span>
                                  <span class="cp-cell-secondary" title="${escapeHtml(radarCard.secondary)}">${escapeHtml(radarCard.secondary)}</span>
                                </span>
                              </button>

                              <button class="cp-cell cp-cell-3${roomsCard.tone === "quiet" ? " cp-cell-quiet" : ""}" data-jump-tab="rooms" type="button">
                                <span class="cp-cell-top">
                                  <span class="cp-cell-idx"><span>05 /</span><b>Rooms</b></span>
                                  <span class="cp-cell-stat">${escapeHtml(roomsCard.stat)}</span>
                                  <span class="cp-cell-go" aria-hidden="true">↗</span>
                                </span>
                                <div class="cp-room-pulse">
                                  ${roomSender ? avatar(roomSender) : ""}
                                  <span class="cp-cell-body" style="margin-top:0;">
                                    <span class="cp-cell-primary" title="${escapeHtml(roomsCard.primary)}">${inlineCode(roomsCard.primary)}</span>
                                    <span class="cp-cell-secondary" title="${escapeHtml(roomsCard.secondary)}">${escapeHtml(roomsCard.secondary)}</span>
                                  </span>
                                </div>
                              </button>

                              <button class="cp-cell cp-cell-3${desktopCard.tone === "live" ? " cp-cell-live" : " cp-cell-quiet"}" data-jump-tab="desktop" type="button">
                                <span class="cp-cell-top">
                                  <span class="cp-cell-idx"><span>06 /</span><b>Desktop</b></span>
                                  <span class="cp-cell-stat${desktopCard.tone === "live" ? " cp-cell-stat-live" : ""}">${desktopCard.tone === "live" ? dot("ok", true) : ""}${escapeHtml(desktopCard.stat)}</span>
                                  <span class="cp-cell-go" aria-hidden="true">↗</span>
                                </span>
                                <div class="cp-stage-row">
                                  <span class="cp-blueprint" aria-hidden="true">
                                    <span class="cp-bp-pane cp-bp-pane-main"></span>
                                    <span class="cp-bp-pane"></span>
                                    <span class="cp-bp-pane"></span>
                                  </span>
                                  <span class="cp-cell-body" style="margin-top:0;">
                                    <span class="cp-cell-primary" title="${escapeHtml(desktopCard.primary)}">${escapeHtml(desktopCard.primary)}</span>
                                    <span class="cp-cell-secondary" title="${escapeHtml(desktopCard.secondary)}">${escapeHtml(desktopCard.secondary)}</span>
                                  </span>
                                </div>
                              </button>
                            `;
                          })()}
                        </div>
                      </section>

                      ${
                        interestItems.length > 0
                          ? `<section class="cp-interest" aria-label="Recent signal">
                              <div class="cp-interest-head">
                                <span>Recent signal</span>
                                <button class="cp-sec-link" data-jump-tab="flights" type="button">All flights →</button>
                              </div>
                              <div class="cp-interest-list">
                                ${interestItems
                                  .map(
                                    (item) => `
                                      <button class="cp-interest-row" ${item.actionAttr} type="button">
                                        ${dot(item.dotTone, Boolean(item.live))}
                                        <span class="cp-interest-title" title="${escapeHtml(item.title)}">${inlineCode(item.title)}</span>
                                        <span class="cp-interest-meta">${escapeHtml(item.meta)}</span>
                                        <span class="cp-interest-meta">${escapeHtml(item.age)}</span>
                                        <span class="cp-interest-go" aria-hidden="true">›</span>
                                      </button>
                                    `,
                                  )
                                  .join("")}
                              </div>
                            </section>`
                          : ""
                      }
                    </div>`
                  : `<div class="cp-ledger-inner">
                      ${
                        statusBanner
                          ? `<div class="info-strip">
                              <span>${escapeHtml(statusBanner)}</span>
                              <button class="btn btn-ghost btn-icon-only" id="btn-dismiss-banner" type="button" title="Dismiss" aria-label="Dismiss">${iconClose()}</button>
                            </div>`
                          : ""
                      }

                      ${renderPreviewDrawer(canContext)}

                      ${activeTab === "radar" ? renderRadarTab(canContext, canMessage) : ""}
                      ${activeTab === "rooms" ? renderRoomsTab(canContext) : ""}
                      ${activeTab === "decisions" ? renderDecisionsTab(canContext, canMessage) : ""}
                      ${activeTab === "desktop" ? renderDesktopTab() : ""}

                      ${
                        showArtifactsSection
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
                                          ${isOpen ? `<div class="inspector cp-inline-only">${renderShowDetailContent(item, idx, canOpenLinks, canContext, false)}${renderShowLinks(item, allFlights)}</div>` : ""}`;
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
                                flightFilter !== "all"
                                  ? `<div class="cp-sec-head">
                                      <span>Flights</span>
                                      <span class="muted-dim">${visibleFlights.length} of ${scopedFlights.length}</span>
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
                                              ${dot(tone === "run" ? "ok" : tone, tone === "run")}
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
                                          ${isOpen ? `<div class="inspector cp-inline-only">${renderFlightDetailContent(f, origIdx, canOpenLinks, canMessage, false)}${renderFlightLinks(f, shows, radarSessionsAll, decisions)}</div>` : ""}`;
                                      })
                                      .join("")}`
                              }
                            </section>`
                          : ""
                      }
                    </div>`
              }
            </main>

            <aside class="cp-inspector-pane" aria-label="Inspector">
              ${renderInspectorPane(allFlights, scopedFlights, shows, radarSessionsAll, decisions, canOpenLinks, canContext, canMessage)}
            </aside>
          </div>

          <footer class="cp-sheet-foot">
            <span class="cp-sheet-foot-left">${dot(liveCount > 0 ? "ok" : "muted", liveCount > 0)}<span>Scout MCP · ${escapeHtml(primaryHost)}</span></span>
            <span>${scopedFlights.length} flights</span>
          </footer>
        </div>
      </div>

      ${
        destMenuOpen
          ? `<div class="cp-backdrop" id="cp-dest-backdrop"></div>
             <div class="cp-menu" role="menu" aria-label="Switch section">
               ${renderNavGroup("now", "Now")}
               ${renderNavGroup("work", "Work")}
               ${renderNavGroup("surfaces", "Surfaces")}
               ${
                 hosts.length > 0
                   ? `<div class="cp-menu-scope">
                       <select id="cp-scope-select-menu" aria-label="Filter by host">
                         <option value="all"${scopeHost === "all" ? " selected" : ""}>All hosts (${hosts.length})</option>
                         ${hosts.map((h) => `<option value="${escapeHtml(h)}"${scopeHost === h ? " selected" : ""}>${escapeHtml(h)}</option>`).join("")}
                       </select>
                     </div>`
                   : ""
               }
             </div>`
          : ""
      }

      ${
        paletteOpen
          ? `<div class="cp-scrim" id="cp-pal-scrim"></div>
             <div class="cp-palette" role="dialog" aria-label="Jump to anything">
               <input class="cp-pal-input" id="cp-pal-input" type="text" value="${escapeHtml(paletteQuery)}" placeholder="Jump to section, flight, decision, preview, or host…" autocomplete="off" />
               <div class="cp-pal-list" id="cp-pal-list">${renderPaletteListHtml()}</div>
               <div class="cp-pal-foot">
                 <span><kbd class="cp-kbd">↑↓</kbd> select</span>
                 <span><kbd class="cp-kbd">↵</kbd> open</span>
                 <span><kbd class="cp-kbd">Esc</kbd> close</span>
               </div>
             </div>`
          : ""
      }
    </div>
  `;

  if (isOverview && !launchIntroPlayed && launchIntroTimer === null) {
    launchIntroTimer = window.setTimeout(() => {
      launchIntroPlayed = true;
      launchIntroTimer = null;
      document.querySelector(".cp-launchpad")?.classList.remove("cp-launch-intro");
    }, 1250);
  }

  document.getElementById("btn-refresh")?.addEventListener("click", () => void refreshActive());
  document.getElementById("btn-rail-collapse")?.addEventListener("click", () => {
    railCollapsed = !railCollapsed;
    render();
  });
  document.getElementById("btn-dest-menu")?.addEventListener("click", () => {
    destMenuOpen = !destMenuOpen;
    render();
  });
  document.getElementById("cp-dest-backdrop")?.addEventListener("click", () => {
    destMenuOpen = false;
    render();
  });
  document.getElementById("btn-nav-back")?.addEventListener("click", () => popRoute());

  for (const crumb of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-crumb-idx]"))) {
    crumb.addEventListener("click", () => {
      const idx = Number(crumb.dataset.crumbIdx);
      if (Number.isFinite(idx)) popRoute(idx);
    });
  }

  for (const scopeEl of [
    document.getElementById("cp-scope-select") as HTMLSelectElement | null,
    document.getElementById("cp-scope-select-menu") as HTMLSelectElement | null,
  ]) {
    scopeEl?.addEventListener("change", () => {
      scopeHost = scopeEl.value || "all";
      destMenuOpen = false;
      render();
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-set-scope]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      scopeHost = btn.dataset.setScope || "all";
      render();
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-open-palette]"))) {
    btn.addEventListener("click", () => {
      paletteOpen = true;
      paletteQuery = "";
      paletteIndex = 0;
      destMenuOpen = false;
      render();
      document.getElementById("cp-pal-input")?.focus();
    });
  }

  document.getElementById("cp-pal-scrim")?.addEventListener("click", () => {
    paletteOpen = false;
    render();
  });

  const bindPaletteItems = () => {
    for (const itemEl of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-pal-idx]"))) {
      itemEl.addEventListener("click", () => {
        const idx = Number(itemEl.dataset.palIdx);
        currentPaletteEntries[idx]?.run();
      });
    }
  };
  if (paletteOpen) {
    bindPaletteItems();
    const palInput = document.getElementById("cp-pal-input") as HTMLInputElement | null;
    palInput?.addEventListener("input", () => {
      paletteQuery = palInput.value;
      paletteIndex = 0;
      currentPaletteEntries = buildPaletteEntries(allFlights, shows, radarSessionsAll, decisions, hosts);
      const listEl = document.getElementById("cp-pal-list");
      if (listEl) {
        listEl.innerHTML = renderPaletteListHtml();
        bindPaletteItems();
      }
    });
    palInput?.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        paletteIndex = Math.min(Math.max(0, currentPaletteEntries.length - 1), paletteIndex + 1);
        const listEl = document.getElementById("cp-pal-list");
        if (listEl) {
          listEl.innerHTML = renderPaletteListHtml();
          bindPaletteItems();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        paletteIndex = Math.max(0, paletteIndex - 1);
        const listEl = document.getElementById("cp-pal-list");
        if (listEl) {
          listEl.innerHTML = renderPaletteListHtml();
          bindPaletteItems();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        currentPaletteEntries[paletteIndex]?.run();
      } else if (e.key === "Escape") {
        e.preventDefault();
        paletteOpen = false;
        render();
      }
    });
  }

  const launchInput = document.getElementById("cp-launch-search") as HTMLInputElement | null;
  const launchResultsEl = document.getElementById("cp-launch-results");
  const bindLaunchItems = () => {
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-launch-idx]"))) {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.launchIdx);
        launchQuery = "";
        launchMatches[idx]?.run();
      });
    }
  };
  if (launchInput && launchResultsEl) {
    bindLaunchItems();
    const syncLaunchResults = () => {
      if (!launchQuery.trim()) {
        launchResultsEl.hidden = true;
        launchResultsEl.innerHTML = "";
        return;
      }
      const prevQ = paletteQuery;
      paletteQuery = launchQuery;
      launchMatches = buildPaletteEntries(allFlights, shows, radarSessionsAll, decisions, hosts).slice(0, 8);
      paletteQuery = prevQ;
      if (launchIndex >= launchMatches.length) launchIndex = Math.max(0, launchMatches.length - 1);
      launchResultsEl.hidden = false;
      launchResultsEl.innerHTML = renderLaunchResultsHtml(launchMatches);
      bindLaunchItems();
    };
    launchInput.addEventListener("input", () => {
      launchQuery = launchInput.value;
      launchIndex = 0;
      syncLaunchResults();
    });
    launchInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        launchIndex = Math.min(Math.max(0, launchMatches.length - 1), launchIndex + 1);
        syncLaunchResults();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        launchIndex = Math.max(0, launchIndex - 1);
        syncLaunchResults();
      } else if (e.key === "Enter" && launchMatches[launchIndex]) {
        e.preventDefault();
        const run = launchMatches[launchIndex]!.run;
        launchQuery = "";
        run();
      } else if (e.key === "Escape") {
        e.preventDefault();
        launchQuery = "";
        launchInput.value = "";
        syncLaunchResults();
        launchInput.blur();
      }
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-open-flight]"))) {
    btn.addEventListener("click", () => {
      const fid = btn.dataset.openFlight;
      const flight = allFlights.find((f) => f.id === fid);
      if (flight) navigateToEntity({ kind: "flight", id: flight.id }, flightHeadline(flight), true, "flights");
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-open-show]"))) {
    btn.addEventListener("click", () => {
      const sid = btn.dataset.openShow;
      const show = shows.find((s) => s.id === sid);
      if (show) navigateToEntity({ kind: "show", id: show.id }, displayShowMeta(show).primary, true, "artifacts");
    });
  }

  for (const navBtn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-nav-tab]"))) {
    navBtn.addEventListener("click", () => {
      const next = navBtn.dataset.navTab as ControlPlaneTab | undefined;
      if (next) navigateToSection(next, false);
    });
  }

  for (const railFlightBtn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-rail-flight]"))) {
    railFlightBtn.addEventListener("click", () => {
      const fid = railFlightBtn.dataset.railFlight;
      const flight = allFlights.find((f) => f.id === fid);
      if (flight) navigateToEntity({ kind: "flight", id: flight.id }, flightHeadline(flight), true, "flights");
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-link-tab]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const t = btn.dataset.linkTab as ControlPlaneTab | undefined;
      if (t) navigateToSection(t, true);
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-link-show]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.dataset.linkShow;
      const show = shows.find((s) => s.id === id);
      if (show) navigateToEntity({ kind: "show", id: show.id }, displayShowMeta(show).primary, true);
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-link-flight]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.dataset.linkFlight;
      const f = allFlights.find((x) => x.id === id);
      if (f) navigateToEntity({ kind: "flight", id: f.id }, flightHeadline(f), true);
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-link-radar]"))) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ref = btn.dataset.linkRadar;
      if (ref) {
        expandedRadarRef = ref;
        navigateToSection("radar", true);
      }
    });
  }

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
      const targetTab = jumpBtn.dataset.jumpTab as ControlPlaneTab | undefined;
      const targetFilter = jumpBtn.dataset.jumpFilter as typeof flightFilter | undefined;
      if (targetFilter) flightFilter = targetFilter;
      if (targetTab) navigateToSection(targetTab, true);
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
      const item = shows.find((s) => s.id === id);
      const alreadyOpen = expandedShowId === id;
      const push = routeStack[routeStack.length - 1]?.target === null;
      navigateToEntity({ kind: "show", id }, item ? displayShowMeta(item).primary : id, push);
      if (alreadyOpen) {
        expandedShowId = null;
        render();
      }
    });
  }

  for (const rowEl of Array.from(document.querySelectorAll<HTMLElement>("[data-toggle-flight]"))) {
    rowEl.addEventListener("click", () => {
      const id = rowEl.dataset.toggleFlight ?? null;
      if (!id) return;
      const flight = allFlights.find((f) => f.id === id);
      const alreadyOpen = expandedFlightId === id;
      const push = routeStack[routeStack.length - 1]?.target === null;
      navigateToEntity({ kind: "flight", id }, flight ? flightHeadline(flight) : id, push);
      if (alreadyOpen) {
        expandedFlightId = null;
        render();
      }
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

const TAB_ORDER: ControlPlaneTab[] = ["all", "decisions", "flights", "radar", "artifacts", "rooms", "desktop"];

function bindKeyboardShortcuts() {
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      paletteOpen = !paletteOpen;
      paletteQuery = "";
      paletteIndex = 0;
      destMenuOpen = false;
      render();
      if (paletteOpen) document.getElementById("cp-pal-input")?.focus();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key === "[") {
      if (routeStack.length > 1) {
        e.preventDefault();
        popRoute();
      }
      return;
    }

    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (e.key === "/") {
      e.preventDefault();
      paletteOpen = true;
      paletteQuery = "";
      paletteIndex = 0;
      destMenuOpen = false;
      render();
      document.getElementById("cp-pal-input")?.focus();
      return;
    }

    if (e.key === "Escape") {
      if (paletteOpen) {
        e.preventDefault();
        paletteOpen = false;
        render();
        return;
      }
      if (destMenuOpen) {
        e.preventDefault();
        destMenuOpen = false;
        render();
        return;
      }
      if (routeStack.length > 1) {
        e.preventDefault();
        popRoute();
        return;
      }
    }

    if (e.key >= "1" && e.key <= "7") {
      const next = TAB_ORDER[Number(e.key) - 1];
      if (next && next !== activeTab) {
        e.preventDefault();
        navigateToSection(next, false);
      }
      return;
    }

    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (activeTab === "all" || activeTab === "flights")) {
      const allFlights = payload.flights ?? [];
      const hostScoped = scopeHost === "all" ? allFlights : allFlights.filter((f) => f.host === scopeHost);
      const list =
        flightFilter === "live"
          ? hostScoped.filter((f) => !f.terminal)
          : flightFilter === "failed"
            ? hostScoped.filter((f) => stateTone(f.phase || f.state) === "err")
            : hostScoped;
      const scoped = activeTab === "all" ? list.slice(0, 8) : list;
      if (scoped.length === 0) return;
      e.preventDefault();
      const curId = inspectorTarget?.kind === "flight" ? inspectorTarget.id : expandedFlightId ?? scoped[0]?.id;
      const curIdx = Math.max(0, scoped.findIndex((f) => f.id === curId));
      const nextIdx = e.key === "ArrowDown" ? Math.min(scoped.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
      const nextFlight = scoped[nextIdx];
      if (nextFlight) {
        const push = routeStack[routeStack.length - 1]?.target === null;
        navigateToEntity({ kind: "flight", id: nextFlight.id }, flightHeadline(nextFlight), push);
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

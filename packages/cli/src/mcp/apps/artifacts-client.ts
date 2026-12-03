import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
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
  durationMs?: number;
  targetAgentId?: string;
  summary?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  followUrl?: string;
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
const app = new App({ name: "Scout Artifacts & Flights", version: "0.3.0" }, {});

let payload: ArtifactsPayload = { shows: [], flights: [] };
let activeTab: "all" | "artifacts" | "flights" = "all";
let flightFilter: "all" | "live" | "failed" = "all";
let loading = false;
let expandedFlightId: string | null = null;
let expandedShowId: string | null = null;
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

async function refresh() {
  if (loading) return;
  loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_artifacts",
      arguments: { limit: 25 },
    });
    const sc = ((res as any)?.structuredContent ?? {}) as ArtifactsPayload;
    payload = {
      generatedAt: sc.generatedAt ?? Date.now(),
      counts: sc.counts,
      shows: Array.isArray(sc.shows) ? sc.shows : [],
      flights: Array.isArray(sc.flights) ? sc.flights : [],
    };
  } catch {
    // Keep prior payload
  } finally {
    loading = false;
    render();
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
          <span class="agent">${escapeHtml(p.name)}</span>
          <span class="muted">${escapeHtml(p.mime)} · ${escapeHtml(formatBytes(p.size))}</span>
        </div>
        <div class="inline-actions">
          <button class="btn" id="btn-preview-tab" type="button">Open in Tab</button>
          ${canContext ? `<button class="btn" id="btn-preview-attach" type="button">Attach</button>` : ""}
          <button class="btn btn-ghost" id="btn-preview-close" type="button">Close</button>
        </div>
      </div>
      ${
        !p.ok
          ? `<div class="err-quote">${escapeHtml(p.error ?? "Unreadable artifact.")}</div>`
          : p.kind === "image" && p.dataUri
            ? `<img class="preview-img" src="${p.dataUri}" alt="${escapeHtml(p.name)}" />`
            : p.kind === "text" && typeof p.content === "string"
              ? `<pre class="preview-code">${escapeHtml(p.content)}</pre>${p.truncated ? `<div class="muted-dim">Truncated (${p.lineCount ?? 0} lines shown)</div>` : ""}`
              : `<div class="empty">Binary asset (${escapeHtml(p.mime)}, ${escapeHtml(formatBytes(p.size))}).</div>`
      }
    </div>
  `;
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

  const showArtifactsSection = activeTab === "all" || activeTab === "artifacts";
  const showFlightsSection = activeTab === "all" || activeTab === "flights";

  root.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <span class="title">Scout</span>
          <span class="count">
            ${shows.length} ${shows.length === 1 ? "preview" : "previews"} · ${allFlights.length} flights${liveCount > 0 ? ` · <span class="tone-run">${liveCount} live</span>` : ""}
          </span>
        </div>
        <button class="btn btn-ghost" id="btn-refresh" type="button">${loading ? "Syncing…" : "Refresh"}</button>
      </header>

      <nav class="tabbar" aria-label="Scout sections">
        <div class="tabs">
          <button class="tab ${activeTab === "all" ? "active" : ""}" data-tab="all" type="button">Overview</button>
          <button class="tab ${activeTab === "artifacts" ? "active" : ""}" data-tab="artifacts" type="button">Previews <span class="tab-num">${shows.length}</span></button>
          <button class="tab ${activeTab === "flights" ? "active" : ""}" data-tab="flights" type="button">Flights <span class="tab-num">${allFlights.length}</span></button>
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

      ${
        statusBanner
          ? `<div class="info-strip">
              <span>${escapeHtml(statusBanner)}</span>
              <button class="btn btn-ghost" id="btn-dismiss-banner" type="button">Dismiss</button>
            </div>`
          : ""
      }

      ${renderPreviewDrawer(canContext)}

      <main class="body">
        ${
          showArtifactsSection
            ? `<section class="section">
                <div class="sec-bar">
                  <span class="sec-head">Previews</span>
                  <span class="muted-dim">${shows.length}</span>
                </div>
                ${
                  shows.length === 0
                    ? `<div class="empty">No previews yet. Run <code>scout show &lt;file&gt;</code> to publish one.</div>`
                    : `<div class="ledger-head ledger-head-shows">
                        <span>Title</span>
                        <span>Ref</span>
                        <span class="col-r">Age</span>
                      </div>
                      ${shows
                        .map((item, idx) => {
                          const meta = displayShowMeta(item);
                          const isOpen = expandedShowId === item.id;
                          const paths = item.paths ?? [];
                          return `
                            <div class="ledger-row ledger-row-shows ${isOpen ? "selected" : ""}" data-toggle-show="${escapeHtml(item.id)}">
                              <div class="cell-primary">
                                <span class="chev">${isOpen ? "▾" : "▸"}</span>
                                <span class="row-label" title="${escapeHtml(meta.primary)}">${escapeHtml(meta.primary)}</span>
                              </div>
                              <span class="row-id-tag cell-trunc">${paths.length > 0 ? escapeHtml(basename(paths[0])) : escapeHtml(meta.shortId)}</span>
                              <span class="muted-dim col-r">${escapeHtml(relAge(item.createdAt))}</span>
                            </div>
                            ${
                              isOpen
                                ? `<div class="inspector">
                                    <div class="kv-grid">
                                      <span class="kv-k">Show ID</span><span class="kv-v">${escapeHtml(item.id)}</span>
                                      ${item.audience ? `<span class="kv-k">Audience</span><span class="kv-v">${escapeHtml(item.audience)}</span>` : ""}
                                      ${item.author ? `<span class="kv-k">Author</span><span class="kv-v">${escapeHtml(item.author)}</span>` : ""}
                                    </div>
                                    ${item.caption ? `<div class="inspector-copy">${escapeHtml(item.caption)}</div>` : ""}
                                    <div class="inline-actions">
                                      ${paths
                                        .slice(0, 5)
                                        .map(
                                          (p, pIdx) =>
                                            `<button class="pill ${activePreview?.path === p ? "pill-active" : ""}" data-preview-show="${idx}:${pIdx}" type="button" title="${escapeHtml(p)}">${escapeHtml(basename(p))}</button>`,
                                        )
                                        .join("")}
                                      ${canContext ? `<button class="btn" data-attach-show="${idx}" type="button">Attach</button>` : ""}
                                      ${canOpenLinks && item.url ? `<button class="btn btn-ghost" data-open-url="${escapeHtml(item.url)}" type="button">Open page</button>` : ""}
                                    </div>
                                  </div>`
                                : ""
                            }`;
                        })
                        .join("")}`
                }
              </section>`
            : ""
        }

        ${
          showFlightsSection
            ? `<section class="section">
                <div class="sec-bar">
                  <span class="sec-head">Flights</span>
                  <span class="muted-dim">${visibleFlights.length}${flightFilter !== "all" ? ` of ${allFlights.length}` : ""}</span>
                </div>
                ${
                  visibleFlights.length === 0
                    ? `<div class="empty">${flightFilter === "all" ? "No recent flights on this broker." : `No ${flightFilter} flights right now.`}</div>`
                    : `<div class="ledger-head ledger-head-flights">
                        <span>Agent</span>
                        <span>State</span>
                        <span class="col-r">Took</span>
                        <span>Summary</span>
                        <span class="col-r hide-narrow">Age</span>
                      </div>
                      ${visibleFlights
                        .map((f) => {
                          const origIdx = allFlights.indexOf(f);
                          const phase = f.phase || f.state;
                          const tone = stateTone(phase);
                          const label = stateLabel(phase);
                          const isOpen = expandedFlightId === f.id;
                          const isTailOpen = selectedTail?.flightId === f.id;
                          const dur = formatDurationMs(f.durationMs);
                          const isCancelled = tone === "muted";
                          const cleanErr = isCancelled ? "" : cleanErrorExcerpt(f.error);
                          const inlineText =
                            cleanErr ||
                            (f.summary ?? "").replace(/\s+/g, " ").trim() ||
                            (isCancelled ? "Stopped before completion" : "—");
                          const files = f.files ?? [];
                          return `
                            <div class="ledger-row ledger-row-flights ${isCancelled ? "ledger-row-cancelled" : ""} ${isOpen ? "selected" : ""}" data-toggle-flight="${escapeHtml(f.id)}">
                              <div class="cell-primary">
                                <span class="chev">${isOpen ? "▾" : "▸"}</span>
                                <span class="row-label" title="${escapeHtml(f.targetAgentId || f.id)}">${escapeHtml(shortAgentLabel(f.targetAgentId || f.id))}</span>
                              </div>
                              <span class="state-cell tone-${tone}">
                                <span class="dot dot-${tone}"></span>
                                <span>${escapeHtml(label)}</span>
                              </span>
                              <span class="muted col-r">${escapeHtml(dur)}</span>
                              <span class="row-sub ${cleanErr ? "row-sub-err" : ""}" title="${escapeHtml(inlineText)}">${escapeHtml(inlineText)}</span>
                              <span class="muted-dim col-r hide-narrow">${escapeHtml(relAge(f.completedAt ?? f.startedAt))}</span>
                            </div>
                            ${
                              isOpen
                                ? `<div class="inspector">
                                    <div class="kv-grid">
                                      <span class="kv-k">Agent</span><span class="kv-v">${escapeHtml(f.targetAgentId || f.id)}</span>
                                      <span class="kv-k">Flight</span><span class="kv-v">${escapeHtml(f.id)}</span>
                                      ${f.harness ? `<span class="kv-k">Harness</span><span class="kv-v">${escapeHtml(f.harness)}</span>` : ""}
                                      ${f.host ? `<span class="kv-k">Host</span><span class="kv-v">${escapeHtml(f.host)}</span>` : ""}
                                      <span class="kv-k">Duration</span><span class="kv-v">${escapeHtml(dur)}</span>
                                    </div>
                                    ${f.summary ? `<div class="inspector-copy">${escapeHtml(f.summary.slice(0, 420))}</div>` : ""}
                                    ${cleanErr ? `<div class="err-quote">${escapeHtml(cleanErr.slice(0, 420))}</div>` : ""}
                                    ${
                                      files.length > 0
                                        ? `<div class="files">
                                            ${files
                                              .slice(0, 5)
                                              .map(
                                                (p, pIdx) =>
                                                  `<button class="pill ${activePreview?.path === p ? "pill-active" : ""}" data-preview-flight="${origIdx}:${pIdx}" type="button" title="${escapeHtml(p)}">${escapeHtml(basename(p))}</button>`,
                                              )
                                              .join("")}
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
                                      ${f.canCancel && !f.terminal ? `<button class="btn btn-danger" data-cancel-flight="${escapeHtml(f.id)}" type="button">Cancel</button>` : ""}
                                    </div>
                                    ${
                                      openFollowFlightId === f.id && f.followUrl
                                        ? `<div class="follow-drawer">
                                            <div class="follow-bar">
                                              <span class="follow-url" title="${escapeHtml(f.followUrl)}">${escapeHtml(f.followUrl.replace(/^https?:\/\//, ""))}</span>
                                              <div class="follow-bar-actions">
                                                ${canMessage ? `<button class="btn btn-ghost" data-browser-url="${escapeHtml(f.followUrl)}" type="button">In-app browser</button>` : ""}
                                                ${canOpenLinks ? `<button class="btn btn-ghost" data-open-url="${escapeHtml(f.followUrl)}" type="button">External</button>` : ""}
                                                <button class="btn btn-ghost" data-reload-follow="1" type="button">Reload</button>
                                                <button class="btn btn-ghost" data-close-follow="1" type="button">Close</button>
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
                                  </div>`
                                : ""
                            }`;
                        })
                        .join("")}`
                }
              </section>`
            : ""
        }
      </main>
    </div>
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => void refresh());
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
      expandedShowId = expandedShowId === id ? null : id;
      render();
    });
  }

  for (const rowEl of Array.from(document.querySelectorAll<HTMLElement>("[data-toggle-flight]"))) {
    rowEl.addEventListener("click", () => {
      const id = rowEl.dataset.toggleFlight ?? null;
      expandedFlightId = expandedFlightId === id ? null : id;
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
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
  if ((payload.shows?.length ?? 0) === 0 && (payload.flights?.length ?? 0) === 0) {
    void refresh();
  }
}

void boot();

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";

type TailEvent = {
  ts?: number;
  kind?: string;
  source?: string;
  summary?: string;
  title?: string;
  tool?: string;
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

type FlightTailPayload = {
  flightId?: string;
  invocationId?: string | null;
  workId?: string | null;
  targetAgentId?: string | null;
  sessionId?: string | null;
  host?: string | null;
  harness?: string | null;
  state?: string | null;
  phase?: string | null;
  terminal?: boolean;
  canCancel?: boolean;
  summary?: string | null;
  output?: string | null;
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  followUrl?: string | null;
  files?: string[];
  events?: TailEvent[];
};

const TERMINAL_STATES = new Set(["completed", "done", "failed", "cancelled", "canceled", "timed_out", "error"]);
const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();

// Disable ext-apps' synchronous `html.style.height = "max-content"` ResizeObserver hack,
// which can transiently report a smaller height mid-refresh and slice the host iframe.
const app = new App({ name: "Scout Flight Tail", version: "0.3.1" }, {}, { autoResize: false });

const POLL_ACTIVE_MS = 10_000;
const POLL_IDLE_STEPS_MS = [15_000, 25_000, 45_000] as const;
const POLL_ERROR_STEPS_MS = [15_000, 30_000, 60_000] as const;
const POLL_MIN_RESUME_GAP_MS = 8_000;
const POLL_MAX_DURATION_MS = 60 * 60 * 1_000;

let currentFlightId: string | null = null;
let currentData: FlightTailPayload = {};
let pollTimer: number | null = null;
let elapsedTimer: number | null = null;
let polling = false;
let manualRefreshing = false;
let cancelling = false;
let actionNotice: string | null = null;
let followUpText = "";
let activePreview: PreviewPayload | null = null;
let previewLoadingPath: string | null = null;
let cancelledExpanded = false;
let followExpanded = false;
let followFrameNonce = 0;

let unchangedPolls = 0;
let consecutiveErrors = 0;
let lastPollAt = 0;
let pollingStartedAt = 0;
let lastRenderedSignature = "";
let lastSentWidth = 0;
let lastSentHeight = 0;
let sizeSyncRaf: number | null = null;
let appConnected = false;

function normalizePhase(state?: string | null, phase?: string | null): string {
  const s = (phase || state || "queued").toLowerCase();
  if (s === "done" || s === "completed") return "completed";
  if (s === "failed" || s === "error" || s === "timed_out") return "failed";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (s === "waiting" || s === "blocked" || s === "pending_review") return "waiting";
  if (s === "running" || s === "active" || s === "in_progress") return "running";
  if (s === "waking" || s === "starting" || s === "dispatching") return "waking";
  return "queued";
}

function isTerminal(state?: string | null, phase?: string | null): boolean {
  return TERMINAL_STATES.has((phase || state || "").toLowerCase());
}

function phaseLabel(phase: string): string {
  if (phase === "completed") return "Done";
  if (phase === "running") return "Working";
  if (phase === "waking") return "Waking";
  if (phase === "waiting") return "Waiting";
  if (phase === "failed") return "Failed";
  if (phase === "cancelled") return "Cancelled";
  return "Queued";
}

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

function formatDuration(startMs?: number | null, endMs?: number | null): string {
  if (!startMs) return "";
  const diff = Math.max(0, Math.round(((endMs ?? Date.now()) - startMs) / 1000));
  if (diff < 60) return `${diff}s`;
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  return `${mins}m ${secs}s`;
}

function formatTime(ts?: number): string {
  if (!ts) return "";
  const d = new Date(ts > 1e12 ? ts : ts * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function cleanError(raw?: string | null): string {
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
  return trimmed;
}

function extractFromToolResult(raw: unknown): FlightTailPayload {
  const r = (raw ?? {}) as Record<string, any>;
  const sc = (r.structuredContent ?? r) as Record<string, any>;
  const ids = (sc.ids ?? {}) as Record<string, any>;
  const flight = (sc.flight ?? {}) as Record<string, any>;
  const links = (sc.links ?? {}) as Record<string, any>;
  const flightId = sc.flightId ?? ids.flightId ?? flight.id ?? currentFlightId ?? undefined;
  const targetAgentId = sc.targetAgentId ?? ids.targetAgentId ?? flight.targetAgentId ?? null;
  const host =
    sc.host ??
    (typeof targetAgentId === "string" && targetAgentId.includes(".")
      ? targetAgentId.slice(targetAgentId.indexOf(".") + 1)
      : null);
  const state = sc.state ?? flight.state ?? (sc.ok === false ? "failed" : "queued");
  const phase = normalizePhase(state, sc.phase);
  return {
    flightId,
    invocationId: sc.invocationId ?? ids.invocationId ?? flight.invocationId ?? null,
    workId: sc.workId ?? flight.metadata?.workId ?? null,
    targetAgentId,
    sessionId: sc.sessionId ?? ids.targetSessionId ?? flight.sessionId ?? null,
    host,
    harness: sc.harness ?? flight.metadata?.harness ?? currentData.harness ?? null,
    state,
    phase,
    terminal: typeof sc.terminal === "boolean" ? sc.terminal : isTerminal(state, phase),
    canCancel: typeof sc.canCancel === "boolean" ? sc.canCancel : phase === "queued" || phase === "waking",
    summary: sc.summary ?? flight.summary ?? null,
    output: sc.output ?? flight.output ?? null,
    error: sc.error ?? flight.error ?? null,
    startedAt: sc.startedAt ?? flight.startedAt ?? currentData.startedAt ?? Date.now(),
    completedAt: sc.completedAt ?? flight.completedAt ?? null,
    followUrl: sc.followUrl ?? links.follow ?? links.work ?? currentData.followUrl ?? null,
    files: Array.isArray(sc.files) ? sc.files : currentData.files ?? [],
    events: Array.isArray(sc.events) ? sc.events : currentData.events ?? [],
  };
}

function stateTone(phase: string): "ok" | "err" | "warn" | "run" | "muted" {
  if (phase === "completed") return "ok";
  if (phase === "cancelled") return "muted";
  if (phase === "failed") return "err";
  if (phase === "waiting") return "warn";
  return "run";
}

function renderScoutMark(tone: "ok" | "err" | "warn" | "run" | "muted"): string {
  const cls =
    tone === "run" || tone === "warn"
      ? "scout-mark scout-mark-active"
      : tone === "ok"
        ? "scout-mark scout-mark-ok"
        : tone === "err"
          ? "scout-mark scout-mark-err"
          : "scout-mark";
  return `<svg class="${cls}" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M9 1 16 5v8l-7 4-7-4V5Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="M9 4.43 13 6.71v4.58L9 13.57 5 11.29V6.71Z" fill="currentColor" fill-opacity="0.22" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>`;
}

function iconRefresh(spinning = false): string {
  return `<svg class="btn-icon${spinning ? " btn-spin" : ""}" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function iconDetails(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.75" width="12" height="10.5" rx="1.75" stroke="currentColor" stroke-width="1.35"/><path d="M2 6h12" stroke="currentColor" stroke-width="1.2"/></svg>`;
}

function iconBrowser(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M2.75 8h10.5M8 2.5c1.5 1.55 2.25 3.38 2.25 5.5S9.5 11.95 8 13.5C6.5 11.95 5.75 10.12 5.75 8S6.5 4.05 8 2.5Z" stroke="currentColor" stroke-width="1.15"/></svg>`;
}

function iconExternal(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 3h3.5v3.5M13 3l-5.75 5.75M6.75 4H4.5A1.5 1.5 0 0 0 3 5.5v6A1.5 1.5 0 0 0 4.5 13h6a1.5 1.5 0 0 0 1.5-1.5V9.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function iconFile(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 2.5v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>`;
}

function iconAttach(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>`;
}

function iconSend(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.25 8h9.25M8.75 4.25 12.5 8l-3.75 3.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function iconClose(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
}

function isSafeHttpUrl(raw?: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatFollowUrlLabel(raw: string): string {
  try {
    const parsed = new URL(raw);
    const shortPath = parsed.pathname.length > 34 ? `${parsed.pathname.slice(0, 34)}…` : parsed.pathname;
    return `${parsed.host}${shortPath}`;
  } catch {
    return raw;
  }
}

function withNonce(raw: string, nonce: number): string {
  if (nonce <= 0) return raw;
  try {
    const parsed = new URL(raw);
    parsed.searchParams.set("_reload", String(nonce));
    return parsed.toString();
  } catch {
    return raw;
  }
}

function renderFollowDrawer(url: string, options: { canMessage: boolean; canOpenLinks: boolean }): string {
  const frameSrc = withNonce(url, followFrameNonce);
  return `
    <div class="follow-drawer" id="follow-drawer">
      <div class="follow-bar">
        <span class="follow-url" title="${escapeHtml(url)}">
          ${iconDetails()}
          <span>${escapeHtml(formatFollowUrlLabel(url))}</span>
        </span>
        <div class="follow-bar-actions">
          ${
            options.canMessage
              ? `<button class="btn btn-ghost" id="btn-follow-in-app-browser" type="button" title="Open in Antigravity's built-in browser pane">${iconBrowser()}<span>In-app browser</span></button>`
              : ""
          }
          ${
            options.canOpenLinks
              ? `<button class="btn btn-ghost" id="btn-follow-external" type="button" title="Open in system browser">${iconExternal()}<span>External</span></button>`
              : ""
          }
          <button class="btn btn-ghost" id="btn-follow-reload" type="button" title="Reload Scout view" aria-label="Reload Scout view">${iconRefresh()}</button>
          <button class="btn btn-ghost" id="btn-follow-close" type="button" title="Close details" aria-label="Close details">${iconClose()}</button>
        </div>
      </div>
      <iframe
        class="follow-frame"
        id="follow-frame"
        src="${escapeHtml(frameSrc)}"
        title="Scout task details"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      ></iframe>
    </div>
  `;
}

function openFollowInAppBrowser(url: string) {
  actionNotice = "Opening task details in Antigravity's in-app browser…";
  render({ force: true });
  void app
    .sendMessage({
      role: "user",
      content: [{ type: "text", text: `Open ${url} in the in-app browser.` }],
    })
    .catch(() => {});
}

function splitAgentLabel(raw: string): { name: string; host: string } {
  const dot = raw.indexOf(".");
  if (dot <= 0) return { name: raw, host: "" };
  return { name: raw.slice(0, dot), host: raw.slice(dot) };
}

function renderStepper(phase: string): string {
  const terminalLabel = phase === "failed" ? "Failed" : phase === "cancelled" ? "Cancelled" : "Done";
  const steps = [
    { key: "queued", label: "Queued" },
    { key: "waking", label: "Waking" },
    { key: "running", label: phase === "waiting" ? "Waiting" : "Working" },
    { key: "terminal", label: terminalLabel },
  ];
  const activeIdx =
    phase === "queued" ? 0 : phase === "waking" ? 1 : phase === "running" || phase === "waiting" ? 2 : 3;
  const terminalErr = phase === "failed";
  const terminalMuted = phase === "cancelled";

  return `<div class="stepper" role="list" aria-label="Task lifecycle">
    ${steps
      .map((step, i) => {
        const isDone = i < activeIdx || (i === 3 && phase === "completed");
        const isDoneLast = i === 3 && phase === "completed";
        const isActive = i === activeIdx && !isDone;
        const cls = [
          "step",
          isDoneLast ? "step-done-last" : isDone ? "step-done" : "",
          isActive && !terminalErr && !terminalMuted ? "step-active" : "",
          i === 3 && terminalErr ? "step-err" : "",
          i === 3 && terminalMuted ? "step-muted" : "",
          i === 2 && phase === "waiting" ? "step-warn" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return `<div class="${cls}" role="listitem"><span class="step-dot"></span><span>${escapeHtml(step.label)}</span></div>${
          i < steps.length - 1 ? `<span class="step-line ${i < activeIdx && !terminalMuted ? "step-line-done" : ""}"></span>` : ""
        }`;
      })
      .join("")}
  </div>`;
}

function renderPreviewBox(): string {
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
          <button class="btn" id="btn-open-tab" type="button">Open in Tab</button>
          <button class="btn btn-ghost" id="btn-close-preview" type="button">Close</button>
        </div>
      </div>
      ${
        !p.ok
          ? `<div class="err-quote">${escapeHtml(p.error ?? "Unable to preview file.")}</div>`
          : p.kind === "image" && p.dataUri
            ? `<img class="preview-img" src="${p.dataUri}" alt="${escapeHtml(p.name)}" />`
            : p.kind === "text" && typeof p.content === "string"
              ? `<pre class="preview-code">${escapeHtml(p.content)}</pre>${p.truncated ? `<div class="muted-dim">Truncated preview (${p.lineCount ?? 0} lines shown)</div>` : ""}`
              : `<div class="empty">Binary asset (${escapeHtml(p.mime)}, ${escapeHtml(formatBytes(p.size))}). Click Open in Tab to inspect.</div>`
      }
    </div>
  `;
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
    .catch(() => {});
}

async function loadFilePreview(filePath: string) {
  if (activePreview?.path === filePath) {
    activePreview = null;
    render();
    return;
  }
  previewLoadingPath = filePath;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_artifact_preview",
      arguments: { path: filePath, maxBytes: 16_000 },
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
      error: "Preview unavailable.",
    };
  } finally {
    previewLoadingPath = null;
    render();
  }
}

async function cancelCurrentFlight() {
  if (!currentFlightId || cancelling) return;
  cancelling = true;
  actionNotice = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_flight_cancel",
      arguments: { flightId: currentFlightId },
    });
    const sc = ((res as any)?.structuredContent ?? {}) as Record<string, any>;
    actionNotice = sc.detail || (sc.ok ? `Cancelled ${currentFlightId}.` : "Could not cancel flight.");
    await pollOnce();
  } catch {
    actionNotice = "Cancel request failed.";
  } finally {
    cancelling = false;
    render();
  }
}

function stateSignature(): string {
  const phase = normalizePhase(currentData.state, currentData.phase);
  const events = (currentData.events ?? []).slice(-18);
  const lastEv = events[events.length - 1];
  const files = (currentData.files ?? []).slice(0, 8);
  return JSON.stringify([
    currentFlightId,
    phase,
    currentData.state ?? "",
    currentData.targetAgentId ?? "",
    currentData.harness ?? "",
    Boolean(currentData.canCancel),
    currentData.summary ?? "",
    currentData.output ?? "",
    currentData.error ?? "",
    currentData.followUrl ?? "",
    events.length,
    lastEv?.ts ?? 0,
    lastEv?.kind ?? lastEv?.tool ?? "",
    lastEv?.summary ?? lastEv?.title ?? "",
    files,
    cancelling,
    actionNotice ?? "",
    previewLoadingPath ?? "",
    activePreview ? `${activePreview.path}:${activePreview.ok}:${activePreview.kind}:${activePreview.size}` : "",
    cancelledExpanded,
    followExpanded,
    followFrameNonce,
  ]);
}

function scheduleSizeSync(allowShrink = true) {
  if (!appConnected || sizeSyncRaf !== null) return;
  sizeSyncRaf = window.requestAnimationFrame(() => {
    sizeSyncRaf = null;
    const root = document.getElementById("app");
    const target = root?.firstElementChild as HTMLElement | null;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const nextHeight = Math.ceil(rect.height);
    const nextWidth = Math.ceil(window.innerWidth);
    if (nextHeight <= 0) return;
    if (!allowShrink && lastSentHeight > 0 && nextHeight < lastSentHeight) return;
    if (Math.abs(nextHeight - lastSentHeight) < 2 && Math.abs(nextWidth - lastSentWidth) < 2) return;
    lastSentWidth = nextWidth;
    lastSentHeight = nextHeight;
    void app.sendSizeChanged({ width: nextWidth, height: nextHeight });
  });
}

function updateElapsedInPlace() {
  const el = document.getElementById("flight-elapsed");
  if (!el) return;
  const elapsed = formatDuration(currentData.startedAt, currentData.completedAt);
  if (el.textContent !== elapsed) el.textContent = elapsed;
}

function updateRefreshButtonInPlace() {
  const btn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
  if (!btn) return;
  const svg = btn.querySelector("svg");
  if (svg) svg.classList.toggle("btn-spin", manualRefreshing);
  btn.disabled = manualRefreshing;
}

function render(options: { force?: boolean; allowShrink?: boolean } = {}) {
  const root = document.getElementById("app");
  if (!root) return;

  const sig = stateSignature();
  if (!options.force && sig === lastRenderedSignature && root.firstElementChild) {
    updateElapsedInPlace();
    updateRefreshButtonInPlace();
    return;
  }
  lastRenderedSignature = sig;

  const phase = normalizePhase(currentData.state, currentData.phase);
  const terminal = isTerminal(currentData.state, phase);
  const tone = stateTone(phase);
  const agent = currentData.targetAgentId ?? "scout agent";
  const elapsed = formatDuration(currentData.startedAt, currentData.completedAt);
  const events = (currentData.events ?? []).slice(-18);
  const files = (currentData.files ?? []).slice(0, 8);
  const errText = cleanError(currentData.error);
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const followUrl = isSafeHttpUrl(currentData.followUrl) ? currentData.followUrl! : null;
  const canOpenLinks = Boolean(caps?.openLinks && followUrl);
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);
  const canFollow = Boolean(followUrl);

  if (phase === "cancelled" && !cancelledExpanded) {
    const rawSummary = String(currentData.summary ?? currentData.output ?? currentData.error ?? "");
    const supersededMatch = rawSummary.match(/Superseded by flight\s+(flt-[a-z0-9-]+)/i);
    const shortLabel = supersededMatch ? `Routed → ${supersededMatch[1]}` : "Cancelled";
    root.innerHTML = `
      <div class="card-cancelled">
        <div class="head-left">
          <span class="state-cell tone-muted">
            <span class="dot dot-muted"></span>
            <span>${escapeHtml(shortLabel)}</span>
          </span>
          <span class="agent">${escapeHtml(agent.replace(/\.air-local$/i, ""))}</span>
          <span class="muted-dim" id="flight-elapsed">${escapeHtml(elapsed)}</span>
        </div>
        <div class="head-right">
          ${canFollow ? `<button class="btn btn-follow" id="btn-follow" type="button">${iconDetails()}<span>Follow task</span></button>` : ""}
          <button class="btn btn-ghost" id="btn-expand-cancelled" type="button">Details</button>
        </div>
      </div>
    `;
    document.getElementById("btn-follow")?.addEventListener("click", () => {
      cancelledExpanded = true;
      followExpanded = true;
      render({ force: true, allowShrink: true });
    });
    document.getElementById("btn-expand-cancelled")?.addEventListener("click", () => {
      cancelledExpanded = true;
      render({ force: true, allowShrink: true });
    });
    scheduleSizeSync(true);
    return;
  }

  const splitAgent = splitAgentLabel(agent);
  const headHtml = `
    <div class="head-left">
      ${renderScoutMark(tone)}
      <span class="agent-wrap">
        <span class="agent">${escapeHtml(splitAgent.name)}</span>${splitAgent.host ? `<span class="agent-host">${escapeHtml(splitAgent.host)}</span>` : ""}
      </span>
      ${currentData.harness ? `<span class="meta-tag">${escapeHtml(currentData.harness)}</span>` : ""}
      ${currentFlightId ? `<span class="muted-dim flight-id-label">${escapeHtml(currentFlightId)}</span>` : ""}
    </div>
    <div class="head-right">
      <span class="state-cell tone-${tone}">
        <span class="dot dot-${tone}"></span>
        <span>${escapeHtml(phaseLabel(phase))}</span>
      </span>
      <span class="elapsed" id="flight-elapsed">${escapeHtml(elapsed)}</span>
      <span class="head-sep" aria-hidden="true"></span>
      ${
        phase === "cancelled"
          ? `<button class="btn btn-ghost" id="btn-collapse-cancelled" type="button">Minimize</button>`
          : ""
      }
      ${
        currentData.canCancel && !terminal
          ? `<button class="btn btn-danger" id="btn-cancel" type="button">${cancelling ? "Cancelling…" : "Cancel"}</button>`
          : ""
      }
      <button class="btn btn-ghost btn-refresh" id="btn-refresh" type="button"${manualRefreshing ? " disabled" : ""}>${iconRefresh(manualRefreshing)}<span>Refresh</span></button>
      ${
        canFollow
          ? `<button class="btn btn-follow${followExpanded ? " btn-follow-active" : ""}" id="btn-follow" type="button" aria-expanded="${followExpanded ? "true" : "false"}">${iconDetails()}<span>${followExpanded ? "Hide details" : "Follow task"}</span></button>`
          : ""
      }
    </div>
  `;

  const bodyHtml = `
    ${errText && phase !== "cancelled" ? `<div class="err-quote">${escapeHtml(errText)}</div>` : ""}
    ${errText && phase === "cancelled" ? `<div class="inspector-copy">${escapeHtml(errText)}</div>` : ""}
    ${actionNotice ? `<div class="info-strip"><span>${escapeHtml(actionNotice)}</span></div>` : ""}

    ${
      events.length > 0
        ? `<div class="tail" id="flight-tail-list">
            ${events
              .map(
                (ev) => `
              <div class="tail-row">
                <span class="tail-ts">${escapeHtml(formatTime(ev.ts))}</span>
                <span class="tail-kind">${escapeHtml(ev.kind ?? ev.tool ?? "event")}</span>
                <span class="tail-msg">${escapeHtml(ev.summary ?? ev.title ?? "")}</span>
              </div>`,
              )
              .join("")}
          </div>`
        : `<div class="inspector-copy">${
            terminal
              ? escapeHtml((currentData.summary ?? currentData.output ?? "Flight finished.").slice(0, 600))
              : "Listening for live harness tail events…"
          }</div>`
    }

    ${
      terminal && (currentData.summary || currentData.output) && events.length > 0
        ? `<div class="inspector-copy">${escapeHtml((currentData.summary || currentData.output || "").slice(0, 600))}</div>`
        : ""
    }

    ${
      files.length > 0 || (canContext && terminal)
        ? `<div class="flight-meta-row">
            <div class="files">
              ${files
                .map(
                  (f, idx) =>
                    `<button class="pill ${activePreview?.path === f ? "pill-active" : ""}" data-file-idx="${idx}" type="button" title="${escapeHtml(f)}">${iconFile()}<span>${escapeHtml(basename(f))}</span></button>`,
                )
                .join("")}
            </div>
            ${canContext ? `<button class="btn btn-ghost" id="btn-attach" type="button">${iconAttach()}<span>Attach summary</span></button>` : ""}
          </div>`
        : ""
    }

    ${followExpanded && followUrl ? renderFollowDrawer(followUrl, { canMessage, canOpenLinks }) : ""}

    ${renderPreviewBox()}
  `;

  // Preserve tail scroll position across live refreshes.
  const prevTail = document.getElementById("flight-tail-list");
  const prevTailScrollTop = prevTail ? prevTail.scrollTop : 0;
  const wasNearBottom = prevTail ? prevTail.scrollHeight - prevTail.scrollTop - prevTail.clientHeight < 20 : true;

  const dockHasText = followUpText.trim().length > 0;
  const dockBtnClass = `flight-dock-btn${dockHasText ? "" : " flight-dock-btn-idle"}`;
  const dockBtnHtml = `<span>${terminal ? "Continue" : "Follow up"}</span>${iconSend()}`;

  const headSig = JSON.stringify([
    agent,
    currentData.harness ?? "",
    currentFlightId ?? "",
    phase,
    Boolean(currentData.canCancel && !terminal),
    cancelling,
    canFollow,
    followExpanded,
  ]);

  // Patch inside mounted .flight-card when present so the shell, header, and follow-up dock stay intact.
  const existingCard = root.querySelector<HTMLElement>(".flight-card");
  let headRebuilt = true;
  if (existingCard) {
    const headEl = existingCard.querySelector<HTMLElement>(".flight-head");
    const stepperWrap = existingCard.querySelector<HTMLElement>("[data-stepper-slot]");
    const bodyEl = existingCard.querySelector<HTMLElement>(".flight-body");
    if (headEl) {
      if (headEl.dataset.headSig !== headSig) {
        headEl.innerHTML = headHtml;
        headEl.dataset.headSig = headSig;
        headRebuilt = true;
      } else {
        headRebuilt = false;
        updateElapsedInPlace();
        updateRefreshButtonInPlace();
      }
    }
    if (stepperWrap && stepperWrap.dataset.phase !== phase) {
      stepperWrap.innerHTML = renderStepper(phase);
      stepperWrap.dataset.phase = phase;
    }
    if (bodyEl) bodyEl.innerHTML = bodyHtml;

    const existingDock = existingCard.querySelector<HTMLFormElement>("#followup-form");
    const wantDock = Boolean(canMessage && currentFlightId);
    if (wantDock && !existingDock) {
      const dock = document.createElement("form");
      dock.className = "flight-dock";
      dock.id = "followup-form";
      dock.innerHTML = `
        <input class="flight-dock-input" id="followup-input" type="text" value="${escapeHtml(followUpText)}" placeholder="${terminal ? "Continue this Scout task…" : "Send a follow-up to this flight…"}" />
        <button class="${dockBtnClass}" id="followup-submit" type="submit">${dockBtnHtml}</button>
      `;
      existingCard.appendChild(dock);
      wireFollowupDock();
    } else if (!wantDock && existingDock) {
      existingDock.remove();
    } else if (existingDock) {
      const inputEl = existingDock.querySelector<HTMLInputElement>("#followup-input");
      const submitEl = existingDock.querySelector<HTMLButtonElement>("#followup-submit");
      if (inputEl) inputEl.placeholder = terminal ? "Continue this Scout task…" : "Send a follow-up to this flight…";
      if (submitEl) {
        submitEl.className = dockBtnClass;
        submitEl.innerHTML = dockBtnHtml;
      }
    }
  } else {
    root.innerHTML = `
      <div class="flight-card">
        <div class="flight-head" data-head-sig="${escapeHtml(headSig)}">${headHtml}</div>
        <div data-stepper-slot data-phase="${escapeHtml(phase)}">${renderStepper(phase)}</div>
        <div class="flight-body">${bodyHtml}</div>
        ${
          canMessage && currentFlightId
            ? `<form class="flight-dock" id="followup-form">
                <input
                  class="flight-dock-input"
                  id="followup-input"
                  type="text"
                  value="${escapeHtml(followUpText)}"
                  placeholder="${terminal ? "Continue this Scout task…" : "Send a follow-up to this flight…"}"
                />
                <button class="${dockBtnClass}" id="followup-submit" type="submit">${dockBtnHtml}</button>
              </form>`
            : ""
        }
      </div>
    `;
    wireFollowupDock();
  }

  const nextTail = document.getElementById("flight-tail-list");
  if (nextTail) {
    nextTail.scrollTop = wasNearBottom ? nextTail.scrollHeight : prevTailScrollTop;
  }

  if (headRebuilt) {
    document.getElementById("btn-refresh")?.addEventListener("click", () => void pollOnce({ manual: true }));
    document.getElementById("btn-collapse-cancelled")?.addEventListener("click", () => {
      cancelledExpanded = false;
      followExpanded = false;
      render({ force: true, allowShrink: true });
    });
    document.getElementById("btn-cancel")?.addEventListener("click", () => void cancelCurrentFlight());
    document.getElementById("btn-follow")?.addEventListener("click", () => {
      if (!followUrl) return;
      followExpanded = !followExpanded;
      render({ force: true, allowShrink: true });
    });
  }
  document.getElementById("btn-follow-in-app-browser")?.addEventListener("click", () => {
    if (followUrl) openFollowInAppBrowser(followUrl);
  });
  document.getElementById("btn-follow-external")?.addEventListener("click", () => {
    if (followUrl) void app.openLink({ url: followUrl });
  });
  document.getElementById("btn-follow-reload")?.addEventListener("click", () => {
    followFrameNonce += 1;
    render({ force: true, allowShrink: false });
  });
  document.getElementById("btn-follow-close")?.addEventListener("click", () => {
    followExpanded = false;
    render({ force: true, allowShrink: true });
  });
  document.getElementById("btn-attach")?.addEventListener("click", () => {
    const text = `[Scout ${currentFlightId ?? ""} (${phase})] ${currentData.summary ?? currentData.output ?? ""}`.trim();
    void app.updateModelContext({ content: [{ type: "text", text }] });
    actionNotice = "Attached summary to your next message.";
    render({ force: true });
  });
  document.getElementById("btn-close-preview")?.addEventListener("click", () => {
    activePreview = null;
    render({ force: true, allowShrink: true });
  });
  document.getElementById("btn-open-tab")?.addEventListener("click", () => {
    if (activePreview?.path) openFileInTab(activePreview.path);
  });

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-file-idx]"))) {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.fileIdx);
      const filePath = files[idx];
      if (filePath) void loadFilePreview(filePath);
    });
  }

  scheduleSizeSync(options.allowShrink ?? true);
}

function wireFollowupDock() {
  const inputEl = document.getElementById("followup-input") as HTMLInputElement | null;
  inputEl?.addEventListener("input", () => {
    followUpText = inputEl.value;
    const submitEl = document.getElementById("followup-submit") as HTMLButtonElement | null;
    if (submitEl) {
      submitEl.classList.toggle("flight-dock-btn-idle", followUpText.trim().length === 0);
    }
  });

  document.getElementById("followup-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const msg = followUpText.trim();
    if (!msg || !currentFlightId) return;
    const phase = normalizePhase(currentData.state, currentData.phase);
    const terminal = isTerminal(currentData.state, phase);
    const verb = terminal ? "Continue" : "Follow up on";
    const param = terminal ? `continue="${currentFlightId}"` : `ref="${currentFlightId}"`;
    followUpText = "";
    if (inputEl) inputEl.value = "";
    actionNotice = `Sent ${terminal ? "continuation" : "follow-up"} to conversation.`;
    render({ force: true });
    void app
      .sendMessage({
        role: "user",
        content: [{ type: "text", text: `${verb} Scout task ${currentFlightId} (${param}): ${msg}` }],
      })
      .catch(() => {});
  });
}

function nextPollDelayMs(): number {
  if (consecutiveErrors > 0) {
    return POLL_ERROR_STEPS_MS[Math.min(consecutiveErrors - 1, POLL_ERROR_STEPS_MS.length - 1)]!;
  }
  if (unchangedPolls >= 2) {
    const idx = Math.min(unchangedPolls - 2, POLL_IDLE_STEPS_MS.length - 1);
    return POLL_IDLE_STEPS_MS[idx]!;
  }
  return POLL_ACTIVE_MS;
}

async function pollOnce(options: { manual?: boolean } = {}) {
  if (!currentFlightId || polling) return;
  polling = true;
  lastPollAt = Date.now();
  if (options.manual) {
    manualRefreshing = true;
    unchangedPolls = 0;
    consecutiveErrors = 0;
    updateRefreshButtonInPlace();
  }
  const beforeSig = stateSignature();
  try {
    const res = await app.callServerTool({
      name: "scout_flight_tail",
      arguments: { flightId: currentFlightId, limit: 20 },
    });
    currentData = { ...currentData, ...extractFromToolResult(res) };
    consecutiveErrors = 0;
    const afterSig = stateSignature();
    if (afterSig === beforeSig) {
      unchangedPolls += 1;
      updateElapsedInPlace();
    } else {
      unchangedPolls = 0;
      render({ allowShrink: false });
    }
    if (isTerminal(currentData.state, currentData.phase)) {
      stopPolling();
      render({ allowShrink: true });
    }
  } catch {
    consecutiveErrors += 1;
  } finally {
    polling = false;
    if (manualRefreshing) {
      manualRefreshing = false;
      updateRefreshButtonInPlace();
    }
  }
}

function scheduleNextPoll() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!currentFlightId || isTerminal(currentData.state, currentData.phase)) {
    stopPolling();
    return;
  }
  if (document.hidden) return;
  if (pollingStartedAt > 0 && Date.now() - pollingStartedAt > POLL_MAX_DURATION_MS) {
    stopPolling();
    return;
  }
  const delay = nextPollDelayMs();
  pollTimer = window.setTimeout(async () => {
    pollTimer = null;
    if (document.hidden || !currentFlightId || isTerminal(currentData.state, currentData.phase)) return;
    await pollOnce();
    if (currentFlightId && !isTerminal(currentData.state, currentData.phase) && !document.hidden) {
      scheduleNextPoll();
    }
  }, delay);
}

function startPolling() {
  stopPolling();
  if (!currentFlightId || isTerminal(currentData.state, currentData.phase)) return;
  pollingStartedAt = Date.now();
  unchangedPolls = 0;
  consecutiveErrors = 0;
  // Wait one interval instead of firing an immediate redundant poll right after ontoolresult.
  scheduleNextPoll();
  elapsedTimer = window.setInterval(() => {
    if (!document.hidden && !isTerminal(currentData.state, currentData.phase)) {
      updateElapsedInPlace();
    }
  }, 10_000);
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    return;
  }
  if (!currentFlightId || isTerminal(currentData.state, currentData.phase)) return;
  const elapsedSinceLast = Date.now() - lastPollAt;
  if (elapsedSinceLast >= POLL_MIN_RESUME_GAP_MS) {
    void pollOnce().then(() => {
      if (currentFlightId && !isTerminal(currentData.state, currentData.phase) && !document.hidden) {
        scheduleNextPoll();
      }
    });
  } else {
    scheduleNextPoll();
  }
});

app.ontoolinput = ({ arguments: args }) => {
  const a = (args ?? {}) as Record<string, any>;
  if (typeof a.flightId === "string" && a.flightId.trim()) {
    currentFlightId = a.flightId.trim();
  }
  currentData = {
    ...currentData,
    targetAgentId: a.to ?? a.profile ?? a.harness ?? currentData.targetAgentId ?? "scout agent",
    state: currentData.state ?? "waking",
    phase: currentData.phase ?? "waking",
    startedAt: currentData.startedAt ?? Date.now(),
  };
  render();
};

app.ontoolresult = (result) => {
  const next = extractFromToolResult(result);
  currentData = { ...currentData, ...next };
  if (next.flightId) currentFlightId = next.flightId;
  render();
  if (currentFlightId && !isTerminal(currentData.state, currentData.phase)) {
    startPolling();
  } else {
    stopPolling();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  await app.connect();
  appConnected = true;
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render({ force: true, allowShrink: true });
}

void boot();

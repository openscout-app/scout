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

const app = new App({ name: "Scout Flight Tail", version: "0.3.0" }, {});

let currentFlightId: string | null = null;
let currentData: FlightTailPayload = {};
let pollTimer: number | null = null;
let polling = false;
let cancelling = false;
let actionNotice: string | null = null;
let followUpText = "";
let activePreview: PreviewPayload | null = null;
let previewLoadingPath: string | null = null;
let cancelledExpanded = false;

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

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const phase = normalizePhase(currentData.state, currentData.phase);
  const terminal = isTerminal(currentData.state, phase);
  const tone = stateTone(phase);
  const agent = currentData.targetAgentId ?? "scout agent";
  const elapsed = formatDuration(currentData.startedAt, currentData.completedAt);
  const events = (currentData.events ?? []).slice(-18);
  const files = (currentData.files ?? []).slice(0, 8);
  const errText = cleanError(currentData.error);
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canOpenLinks = Boolean(caps?.openLinks && currentData.followUrl);
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);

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
          ${elapsed ? `<span class="muted-dim">${escapeHtml(elapsed)}</span>` : ""}
        </div>
        <div class="head-right">
          ${canOpenLinks ? `<button class="btn btn-ghost" id="btn-follow" type="button">Scout</button>` : ""}
          <button class="btn btn-ghost" id="btn-expand-cancelled" type="button">Details</button>
        </div>
      </div>
    `;
    document.getElementById("btn-follow")?.addEventListener("click", () => {
      if (currentData.followUrl) void app.openLink({ url: currentData.followUrl });
    });
    document.getElementById("btn-expand-cancelled")?.addEventListener("click", () => {
      cancelledExpanded = true;
      render();
    });
    return;
  }

  const splitAgent = splitAgentLabel(agent);

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          ${renderScoutMark(tone)}
          <span class="agent-wrap">
            <span class="agent">${escapeHtml(splitAgent.name)}</span>${splitAgent.host ? `<span class="agent-host">${escapeHtml(splitAgent.host)}</span>` : ""}
          </span>
          ${currentData.harness ? `<span class="meta-tag">${escapeHtml(currentData.harness)}</span>` : ""}
          ${currentFlightId ? `<span class="muted-dim">${escapeHtml(currentFlightId)}</span>` : ""}
        </div>
        <div class="head-right">
          <span class="state-cell tone-${tone}">
            <span class="dot dot-${tone}"></span>
            <span>${escapeHtml(phaseLabel(phase))}</span>
          </span>
          ${elapsed ? `<span class="elapsed">${escapeHtml(elapsed)}</span>` : ""}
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
          <button class="btn btn-ghost" id="btn-refresh" type="button">${polling ? "…" : "Refresh"}</button>
          ${canOpenLinks ? `<button class="btn btn-ghost" id="btn-follow" type="button">Scout ↗</button>` : ""}
        </div>
      </div>

      ${renderStepper(phase)}

      <div class="flight-body">
        ${errText && phase !== "cancelled" ? `<div class="err-quote">${escapeHtml(errText)}</div>` : ""}
        ${errText && phase === "cancelled" ? `<div class="inspector-copy">${escapeHtml(errText)}</div>` : ""}
        ${actionNotice ? `<div class="info-strip"><span>${escapeHtml(actionNotice)}</span></div>` : ""}

        ${
          events.length > 0
            ? `<div class="tail">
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
                        `<button class="pill ${activePreview?.path === f ? "pill-active" : ""}" data-file-idx="${idx}" type="button" title="${escapeHtml(f)}">${escapeHtml(basename(f))}</button>`,
                    )
                    .join("")}
                </div>
                ${canContext ? `<button class="btn btn-ghost" id="btn-attach" type="button">+ Attach summary</button>` : ""}
              </div>`
            : ""
        }

        ${renderPreviewBox()}
      </div>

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
              <button class="flight-dock-btn" type="submit">${terminal ? "Continue" : "Follow up"}</button>
            </form>`
          : ""
      }
    </div>
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => void pollOnce());
  document.getElementById("btn-collapse-cancelled")?.addEventListener("click", () => {
    cancelledExpanded = false;
    render();
  });
  document.getElementById("btn-cancel")?.addEventListener("click", () => void cancelCurrentFlight());
  document.getElementById("btn-follow")?.addEventListener("click", () => {
    if (currentData.followUrl) void app.openLink({ url: currentData.followUrl });
  });
  document.getElementById("btn-attach")?.addEventListener("click", () => {
    const text = `[Scout ${currentFlightId ?? ""} (${phase})] ${currentData.summary ?? currentData.output ?? ""}`.trim();
    void app.updateModelContext({ content: [{ type: "text", text }] });
    actionNotice = "Attached summary to your next message.";
    render();
  });
  document.getElementById("btn-close-preview")?.addEventListener("click", () => {
    activePreview = null;
    render();
  });
  document.getElementById("btn-open-tab")?.addEventListener("click", () => {
    if (activePreview?.path) openFileInTab(activePreview.path);
  });

  const inputEl = document.getElementById("followup-input") as HTMLInputElement | null;
  inputEl?.addEventListener("input", () => {
    followUpText = inputEl.value;
  });

  document.getElementById("followup-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const msg = followUpText.trim();
    if (!msg || !currentFlightId) return;
    const verb = terminal ? "Continue" : "Follow up on";
    const param = terminal ? `continue="${currentFlightId}"` : `ref="${currentFlightId}"`;
    followUpText = "";
    actionNotice = `Sent ${terminal ? "continuation" : "follow-up"} to conversation.`;
    render();
    void app
      .sendMessage({
        role: "user",
        content: [{ type: "text", text: `${verb} Scout task ${currentFlightId} (${param}): ${msg}` }],
      })
      .catch(() => {});
  });

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-file-idx]"))) {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.fileIdx);
      const filePath = files[idx];
      if (filePath) void loadFilePreview(filePath);
    });
  }
}

async function pollOnce() {
  if (!currentFlightId || polling) return;
  polling = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_flight_tail",
      arguments: { flightId: currentFlightId, limit: 20 },
    });
    currentData = { ...currentData, ...extractFromToolResult(res) };
    if (isTerminal(currentData.state, currentData.phase)) stopPolling();
  } catch {
    // Keep last known snapshot on transient poll errors
  } finally {
    polling = false;
    render();
  }
}

function startPolling() {
  stopPolling();
  if (!currentFlightId || isTerminal(currentData.state, currentData.phase)) return;
  void pollOnce();
  pollTimer = window.setInterval(() => {
    if (isTerminal(currentData.state, currentData.phase)) {
      stopPolling();
      return;
    }
    void pollOnce();
  }, 2500);
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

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
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
}

void boot();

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

type WorkTopologyMember = {
  flightId?: string | null;
  workId?: string | null;
  label: string;
  agentId?: string | null;
  harness?: string | null;
  role?: string | null;
  state: string;
  phase: string;
  terminal: boolean;
  round?: number | null;
  summary?: string | null;
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  durationMs?: number | null;
};

type WorkTopology = {
  kind: "solo" | "relay" | "swarm";
  isSwarm: boolean;
  rootWorkId?: string | null;
  sweepRunId?: string | null;
  boardChannel?: string | null;
  roomId?: string | null;
  memberCount: number;
  activeCount: number;
  completedCount: number;
  failedCount: number;
  waitingCount: number;
  members: WorkTopologyMember[];
};

type WorkArtifact = {
  id: string;
  kind: string;
  label: string;
  path?: string | null;
  ref?: string | null;
  round?: number | null;
  sha256?: string | null;
  workId?: string | null;
  createdAt?: number | null;
};

type WorkTabId = "overview" | "swarm" | "tail" | "artifacts";

type FlightTailPayload = {
  flightId?: string;
  invocationId?: string | null;
  workId?: string | null;
  title?: string | null;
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
  waitingOn?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  followUrl?: string | null;
  workUrl?: string | null;
  prompt?: string | null;
  hostIsLocal?: boolean | null;
  hostName?: string | null;
  files?: string[];
  artifacts?: WorkArtifact[];
  topology?: WorkTopology | null;
  selectedFlightId?: string | null;
  events?: TailEvent[];
};

const TERMINAL_STATES = new Set(["completed", "done", "failed", "cancelled", "canceled", "timed_out", "error"]);
const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();

// Disable ext-apps' synchronous `html.style.height = "max-content"` ResizeObserver hack,
// which can transiently report a smaller height mid-refresh and slice the host iframe.
const app = new App({ name: "Scout Flight Tail", version: "0.3.2" }, {}, { autoResize: false });

const POLL_ACTIVE_MS = 2_500;
const POLL_IDLE_STEPS_MS = [4_000, 7_000, 12_000] as const;
const POLL_ERROR_STEPS_MS = [5_000, 10_000, 20_000] as const;
const POLL_MIN_RESUME_GAP_MS = 2_500;
const POLL_MAX_DURATION_MS = 60 * 60 * 1_000;

let currentFlightId: string | null = null;
let currentData: FlightTailPayload = {};
let activeTab: WorkTabId = "overview";
let selectedMemberFlightId: string | null = null;
let pollError: string | null = null;
let pollTimer: number | null = null;
let elapsedTimer: number | null = null;
let polling = false;
let manualRefreshing = false;
let refreshSpinning = false;
let refreshSpinFallbackTimer: number | null = null;
let cancelling = false;
let actionNotice: string | null = null;
let followUpText = "";
let activePreview: PreviewPayload | null = null;
let previewLoadingPath: string | null = null;
let cancelledExpanded = false;
let promptExpanded = false;
let hydrated = false;
const COPY_FEEDBACK_MS = 1_100;

let unchangedPolls = 0;
let consecutiveErrors = 0;
let lastPollAt = 0;
let pollingStartedAt = 0;
let lastRenderedSignature = "";
let lastSentWidth = 0;
let lastSentHeight = 0;
let sizeSyncRaf: number | null = null;
let pendingAllowShrink = false;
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
    invocationId: sc.invocationId ?? ids.invocationId ?? flight.invocationId ?? currentData.invocationId ?? null,
    workId: sc.workId ?? ids.workId ?? flight.metadata?.workId ?? currentData.workId ?? null,
    title: sc.title ?? currentData.title ?? null,
    targetAgentId: targetAgentId ?? currentData.targetAgentId ?? null,
    sessionId: sc.sessionId ?? ids.targetSessionId ?? flight.sessionId ?? currentData.sessionId ?? null,
    host: host ?? currentData.host ?? null,
    harness: sc.harness ?? flight.metadata?.harness ?? currentData.harness ?? null,
    state,
    phase,
    terminal: typeof sc.terminal === "boolean" ? sc.terminal : isTerminal(state, phase),
    canCancel: typeof sc.canCancel === "boolean" ? sc.canCancel : phase === "queued" || phase === "waking",
    summary: sc.summary ?? flight.summary ?? currentData.summary ?? null,
    output: sc.output ?? flight.output ?? currentData.output ?? null,
    error: sc.error ?? flight.error ?? currentData.error ?? null,
    waitingOn: typeof sc.waitingOn === "string" ? sc.waitingOn : (sc.waitingOn === null ? null : currentData.waitingOn ?? null),
    startedAt: sc.startedAt ?? flight.startedAt ?? currentData.startedAt ?? Date.now(),
    completedAt: sc.completedAt ?? flight.completedAt ?? currentData.completedAt ?? null,
    followUrl: sc.followUrl ?? links.follow ?? links.work ?? currentData.followUrl ?? null,
    workUrl: links.work ?? sc.workUrl ?? currentData.workUrl ?? null,
    prompt: pickPrompt(sc.prompt, sc.invocation?.task, flight.task, currentData.prompt),
    hostIsLocal: typeof sc.hostIsLocal === "boolean" ? sc.hostIsLocal : currentData.hostIsLocal ?? null,
    hostName: sc.hostName ?? currentData.hostName ?? host ?? null,
    files: Array.isArray(sc.files) ? sc.files : currentData.files ?? [],
    artifacts: Array.isArray(sc.artifacts) ? sc.artifacts : currentData.artifacts ?? [],
    topology: sc.topology && typeof sc.topology === "object" ? (sc.topology as WorkTopology) : currentData.topology ?? null,
    selectedFlightId: typeof sc.selectedFlightId === "string" ? sc.selectedFlightId : currentData.selectedFlightId ?? null,
    events: Array.isArray(sc.events) ? sc.events : currentData.events ?? [],
  };
}

function pickPrompt(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return null;
}

/** Compact tail of a long id: `session-mx98l1vf-amxstb.air-local` -> `amxstb`. */
function shortIdTail(id: string, max = 6): string {
  const base = id.split(".")[0] || id;
  const parts = base.split(/[-_:/]/).filter(Boolean);
  const last = parts[parts.length - 1] ?? base;
  const tail = last.length >= 4 ? last : base.replace(/[^a-z0-9]/gi, "");
  return tail.length > max + 2 ? tail.slice(-max) : tail;
}

type HeadIdentity = {
  agentText: string;
  agentFull: string;
  hostText: string;
  hostFull: string;
  hostTitle: string;
};

function headIdentity(agent: string): HeadIdentity {
  const split = splitAgentLabel(agent);
  const agentFull = currentData.targetAgentId ?? agent;
  const agentText = /^session-/i.test(split.name)
    ? `session ${shortIdTail(split.name)}`
    : split.name.length > 28
      ? `${split.name.slice(0, 26)}…`
      : split.name;
  const suffixHost = split.host.replace(/^\./, "");
  const hostFull = currentData.hostName ?? currentData.host ?? suffixHost;
  if (currentData.hostIsLocal) {
    return {
      agentText,
      agentFull,
      hostText: "local",
      hostFull: hostFull || "local",
      hostTitle: hostFull ? `This machine · ${hostFull} · click to copy` : "This machine",
    };
  }
  const shortHost = suffixHost || hostFull || "";
  const hostText = shortHost.length > 18 ? `${shortHost.slice(0, 16)}…` : shortHost;
  return {
    agentText,
    agentFull,
    hostText,
    hostFull: hostFull || shortHost,
    hostTitle: hostFull ? `${hostFull} · click to copy` : "",
  };
}

function copyChipHtml(opts: { label?: string; value: string; full: string; cls?: string; attr?: string }): string {
  const label = opts.label ? `<span class="chip-label">${escapeHtml(opts.label)}</span>` : "";
  return `<button class="id-chip${opts.cls ? ` ${opts.cls}` : ""}" type="button" data-copy="${escapeHtml(opts.full)}" title="${escapeHtml(`${opts.full} · click to copy`)}" aria-label="Copy ${escapeHtml(opts.label ?? "")} ${escapeHtml(opts.full)}"${opts.attr ? ` ${opts.attr}` : ""}>${label}<span class="chip-val" data-chip-val>${escapeHtml(opts.value)}</span></button>`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Sandboxed MCP App frames often lack clipboard-write; fall back below.
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function flashCopied(chip: HTMLElement, ok: boolean) {
  const val = chip.querySelector<HTMLElement>("[data-chip-val]");
  if (!val || chip.dataset.copying === "1") return;
  const original = val.textContent ?? "";
  chip.dataset.copying = "1";
  chip.style.minWidth = `${chip.getBoundingClientRect().width}px`;
  chip.classList.add(ok ? "chip-copied" : "chip-copy-failed");
  val.textContent = ok ? "copied" : "copy failed";
  window.setTimeout(() => {
    chip.classList.remove("chip-copied", "chip-copy-failed");
    if (val.textContent === "copied" || val.textContent === "copy failed") val.textContent = original;
    chip.style.minWidth = "";
    delete chip.dataset.copying;
  }, COPY_FEEDBACK_MS);
}

function wireCopyDelegation(cardEl: HTMLElement) {
  cardEl.addEventListener("click", (event) => {
    const chip = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-copy]");
    if (!chip || !cardEl.contains(chip)) return;
    const full = chip.dataset.copy ?? "";
    if (!full) return;
    event.preventDefault();
    void copyText(full).then((ok) => flashCopied(chip, ok));
  });
}

function showUrl(): string | null {
  const work = isSafeHttpUrl(currentData.workUrl) ? currentData.workUrl! : null;
  const follow = isSafeHttpUrl(currentData.followUrl) ? currentData.followUrl! : null;
  return work ?? follow;
}

function openShowLink() {
  const url = showUrl();
  if (!url) return;
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const fallback = () => {
    window.open(url, "_blank", "noopener,noreferrer");
  };
  if (caps?.openLinks) {
    void app
      .openLink({ url })
      .then((res) => {
        if ((res as { isError?: boolean } | undefined)?.isError) fallback();
      })
      .catch(fallback);
  } else {
    fallback();
  }
}

function renderIdsRow(): string {
  const chips: string[] = [];
  const flightId = currentFlightId ?? currentData.flightId ?? "";
  if (flightId) chips.push(copyChipHtml({ label: "flight", value: shortIdTail(flightId), full: flightId }));
  const sessionId = currentData.sessionId ?? "";
  const agentName = splitAgentLabel(currentData.targetAgentId ?? "").name;
  const sessionDupesAgent = /^session-/i.test(agentName) && shortIdTail(agentName) === shortIdTail(sessionId);
  if (sessionId && !sessionDupesAgent) {
    chips.push(copyChipHtml({ label: "session", value: shortIdTail(sessionId), full: sessionId }));
  }
  if (currentData.workId) chips.push(copyChipHtml({ label: "work", value: shortIdTail(currentData.workId), full: currentData.workId }));
  if (currentData.invocationId && !flightId) {
    chips.push(copyChipHtml({ label: "ref", value: shortIdTail(currentData.invocationId), full: currentData.invocationId }));
  }
  const promptToggle = currentData.prompt
    ? `<button class="prompt-toggle" id="btn-prompt-toggle" type="button" aria-expanded="${promptExpanded ? "true" : "false"}" aria-controls="flight-prompt">${iconChevron(promptExpanded)}<span>Prompt</span></button>`
    : "";
  if (chips.length === 0 && !promptToggle) return "";
  return `<div class="flight-ids"><div class="ids-left">${chips.join("")}</div>${promptToggle}</div>`;
}

function renderPromptBox(prompt: string): string {
  return `<div class="prompt-box" id="flight-prompt">
    <pre class="prompt-text">${escapeHtml(prompt)}</pre>
    <div class="prompt-foot">
      ${copyChipHtml({ value: "Copy prompt", full: prompt, cls: "id-chip-plain" })}
    </div>
  </div>`;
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

function iconChevron(open: boolean): string {
  return `<svg class="btn-icon chevron${open ? " chevron-open" : ""}" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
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

function openFollowUrl(url: string) {
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  if (caps?.openLinks) {
    void app.openLink({ url }).catch(() => {});
    return;
  }
  if (caps?.message) {
    actionNotice = "Opening task details in browser…";
    render({ force: true });
    void app
      .sendMessage({
        role: "user",
        content: [{ type: "text", text: `Open ${url} in the browser.` }],
      })
      .catch(() => {});
  }
}

function getEffectiveArtifacts(): WorkArtifact[] {
  const explicit = currentData.artifacts ?? [];
  if (explicit.length > 0) return explicit;
  return (currentData.files ?? []).map((filePath, idx) => ({
    id: `file-${idx}-${basename(filePath)}`,
    kind: /\.(png|jpe?g|webp|gif|svg)$/i.test(filePath) ? "image" : "file",
    label: basename(filePath),
    path: filePath,
  }));
}

function getAvailableTabs(): Array<{ id: WorkTabId; label: string; badge?: string; activeBadge?: boolean }> {
  const topology = currentData.topology;
  const artifacts = getEffectiveArtifacts();
  const events = currentData.events ?? [];
  const tabs: Array<{ id: WorkTabId; label: string; badge?: string; activeBadge?: boolean }> = [
    { id: "overview", label: "Overview" },
  ];
  if (topology?.isSwarm) {
    const badge =
      topology.activeCount > 0
        ? `${topology.activeCount}/${topology.memberCount}`
        : String(topology.memberCount);
    tabs.push({
      id: "swarm",
      label: "Swarm",
      badge,
      activeBadge: topology.activeCount > 0,
    });
  }
  tabs.push({
    id: "tail",
    label: "Tail",
    ...(events.length > 0 ? { badge: String(events.length) } : {}),
  });
  if (artifacts.length > 0) {
    tabs.push({
      id: "artifacts",
      label: "Artifacts",
      badge: String(artifacts.length),
    });
  }
  return tabs;
}

function renderWorkTabs(): string {
  const tabs = getAvailableTabs();
  if (!tabs.some((t) => t.id === activeTab)) {
    activeTab = "overview";
  }
  return `<div class="work-tabs" role="tablist" aria-label="Work views">
    ${tabs
      .map(
        (tab) => `<button
          type="button"
          role="tab"
          class="work-tab${activeTab === tab.id ? " work-tab-active" : ""}"
          aria-selected="${activeTab === tab.id ? "true" : "false"}"
          data-work-tab="${tab.id}"
        ><span>${escapeHtml(tab.label)}</span>${
          tab.badge
            ? `<span class="work-tab-badge${tab.activeBadge ? " work-tab-badge-active" : ""}">${escapeHtml(tab.badge)}</span>`
            : ""
        }</button>`,
      )
      .join("")}
  </div>`;
}

function renderSwarmPane(): string {
  const topology = currentData.topology;
  if (!topology || topology.members.length === 0) {
    return `<div class="inspector-copy">No swarm workers attached yet.</div>`;
  }
  const summaryParts = [
    `${topology.memberCount} worker${topology.memberCount === 1 ? "" : "s"}`,
    topology.activeCount > 0 ? `${topology.activeCount} active` : null,
    topology.waitingCount > 0 ? `${topology.waitingCount} waiting` : null,
    topology.completedCount > 0 ? `${topology.completedCount} done` : null,
    topology.failedCount > 0 ? `${topology.failedCount} failed` : null,
  ].filter(Boolean);
  const selectedId = selectedMemberFlightId ?? currentData.selectedFlightId ?? currentFlightId;
  return `
    <div class="swarm-summary">
      <span>${escapeHtml(summaryParts.join(" · "))}</span>
      ${topology.boardChannel ? `<span class="mono">#${escapeHtml(topology.boardChannel)}</span>` : ""}
    </div>
    <div class="swarm-list">
      ${topology.members
        .map((m, idx) => {
          const memberPhase = normalizePhase(m.state, m.phase);
          const memberTone = stateTone(memberPhase);
          const isSelected = Boolean(m.flightId && m.flightId === selectedId);
          const subText = (m.error || m.summary || m.agentId || m.workId || "").slice(0, 120);
          const durText = m.startedAt ? formatDuration(m.startedAt, m.completedAt) : (m.round ? `r${m.round}` : "");
          return `<button
            type="button"
            class="swarm-row${isSelected ? " swarm-row-selected" : ""}"
            data-swarm-flight="${escapeHtml(m.flightId ?? "")}"
            data-swarm-idx="${idx}"
            ${m.flightId ? "" : "disabled"}
            title="${escapeHtml(m.flightId ? `Inspect live tail for ${m.label}` : `${m.label} (${phaseLabel(memberPhase)})`)}"
          >
            <span class="swarm-row-main">
              <span class="swarm-row-title">
                <span class="dot dot-${memberTone}"></span>
                <span>${escapeHtml(m.label)}</span>
                ${m.role ? `<span class="meta-tag">${escapeHtml(m.role)}</span>` : ""}
                ${m.harness ? `<span class="meta-tag">${escapeHtml(m.harness)}</span>` : ""}
              </span>
              ${subText ? `<span class="swarm-row-sub">${escapeHtml(subText)}</span>` : ""}
            </span>
            <span class="swarm-row-meta">
              <span>${escapeHtml(phaseLabel(memberPhase))}</span>
              ${durText ? `<span>${escapeHtml(durText)}</span>` : ""}
            </span>
          </button>`;
        })
        .join("")}
    </div>
  `;
}

function renderArtifactsPane(): string {
  const artifacts = getEffectiveArtifacts();
  if (artifacts.length === 0) {
    return `<div class="inspector-copy">No files or evidence captured yet.</div>`;
  }
  return `<div class="artifact-list">
    ${artifacts
      .map((art, idx) => {
        const previewable = Boolean(art.path);
        const isSelected = Boolean(art.path && activePreview?.path === art.path);
        const subtitle = art.path || art.ref || "";
        return `<button
          type="button"
          class="artifact-row${isSelected ? " artifact-row-selected" : ""}"
          data-artifact-idx="${idx}"
          ${previewable ? "" : "disabled"}
          title="${escapeHtml(subtitle)}"
        >
          <span class="artifact-row-main">
            <span class="artifact-row-title">
              ${iconFile()}
              <span>${escapeHtml(art.label)}</span>
              <span class="meta-tag">${escapeHtml(art.kind)}</span>
              ${art.round ? `<span class="meta-tag">r${art.round}</span>` : ""}
            </span>
            ${subtitle ? `<span class="artifact-row-sub mono">${escapeHtml(subtitle)}</span>` : ""}
          </span>
          <span class="artifact-row-meta">
            ${art.sha256 ? `<span>${escapeHtml(art.sha256.slice(0, 8))}</span>` : ""}
            ${previewable ? `<span>${isSelected ? "Close" : "Preview"}</span>` : ""}
          </span>
        </button>`;
      })
      .join("")}
  </div>`;
}

function renderTailFilterBar(): string {
  const topology = currentData.topology;
  if (!topology?.isSwarm) return "";
  const withFlights = topology.members.filter((m) => Boolean(m.flightId));
  if (withFlights.length < 2) return "";
  const activeId = selectedMemberFlightId ?? currentData.selectedFlightId ?? currentFlightId;
  return `<div class="tail-filter-bar">
    ${withFlights
      .map((m) => {
        const id = m.flightId!;
        const active = id === activeId;
        const memberTone = stateTone(normalizePhase(m.state, m.phase));
        return `<button type="button" class="pill${active ? " pill-active" : ""}" data-tail-member="${escapeHtml(id)}">
          <span class="dot dot-${memberTone}"></span>
          <span>${escapeHtml(m.label.slice(0, 26))}</span>
        </button>`;
      })
      .join("")}
  </div>`;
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
          <span class="preview-name" title="${escapeHtml(p.path)}">${escapeHtml(p.name)}</span>
          <span class="muted-dim" title="${escapeHtml(p.mime)}">${escapeHtml(formatBytes(p.size))}</span>
        </div>
        <div class="inline-actions">
          <button class="btn btn-ghost" id="btn-open-tab" type="button">Open in Tab</button>
          <button class="btn btn-ghost btn-icon-only" id="btn-close-preview" type="button" title="Close preview" aria-label="Close preview">${iconClose()}</button>
        </div>
      </div>
      ${
        !p.ok
          ? `<div class="err-quote">${escapeHtml(p.error ?? "Unable to preview file.")}</div>`
          : p.kind === "image" && p.dataUri
            ? `<img class="preview-img" src="${p.dataUri}" alt="${escapeHtml(p.name)}" />`
            : p.kind === "text" && typeof p.content === "string"
              ? `<pre class="preview-code">${escapeHtml(p.content)}</pre>${p.truncated ? `<div class="muted-dim">First ${p.lineCount ?? 0} lines</div>` : ""}`
              : `<div class="empty">Binary file · ${escapeHtml(p.mime)}</div>`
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

function tailRowKey(ev: TailEvent): string {
  return `${ev.ts ?? ""}|${ev.kind ?? ev.tool ?? "event"}|${ev.summary ?? ev.title ?? ""}`;
}

function stateSignature(): string {
  const phase = normalizePhase(currentData.state, currentData.phase);
  const events = (currentData.events ?? []).slice(-18);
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
    currentData.waitingOn ?? "",
    currentData.followUrl ?? "",
    currentData.workUrl ?? "",
    currentData.sessionId ?? "",
    currentData.workId ?? "",
    currentData.invocationId ?? "",
    currentData.hostIsLocal ?? null,
    currentData.hostName ?? "",
    currentData.prompt ?? "",
    promptExpanded,
    activeTab,
    selectedMemberFlightId ?? currentData.selectedFlightId ?? "",
    pollError ?? "",
    currentData.topology
      ? [
          currentData.topology.kind,
          currentData.topology.isSwarm,
          currentData.topology.memberCount,
          currentData.topology.activeCount,
          currentData.topology.completedCount,
          currentData.topology.failedCount,
          currentData.topology.waitingCount,
          currentData.topology.members.map((m) => `${m.flightId ?? m.workId ?? m.label}:${m.phase}:${m.summary ?? ""}`),
        ]
      : null,
    (currentData.artifacts ?? []).map((a) => `${a.id}:${a.kind}:${a.path ?? a.ref ?? ""}`),
    events.map(tailRowKey),
    files,
    cancelling,
    actionNotice ?? "",
    previewLoadingPath ?? "",
    activePreview ? `${activePreview.path}:${activePreview.ok}:${activePreview.kind}:${activePreview.size}` : "",
    cancelledExpanded,
  ]);
}

function scheduleSizeSync(allowShrink = true) {
  if (!appConnected) return;
  pendingAllowShrink = pendingAllowShrink || allowShrink;
  if (sizeSyncRaf !== null) return;
  sizeSyncRaf = window.requestAnimationFrame(() => {
    sizeSyncRaf = null;
    const allowShrinkNow = pendingAllowShrink;
    pendingAllowShrink = false;
    const root = document.getElementById("app");
    const target = root?.firstElementChild as HTMLElement | null;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const nextHeight = Math.ceil(rect.height);
    const nextWidth = Math.ceil(window.innerWidth);
    if (nextHeight <= 0) return;
    if (!allowShrinkNow && lastSentHeight > 0 && nextHeight < lastSentHeight) return;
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
  if (manualRefreshing) {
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
  // Let the current spin cycle finish cleanly at 360deg instead of snapping mid-turn.
  if (svg && !document.hidden) {
    const finish = () => {
      if (!manualRefreshing) stopRefreshSpinNow();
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

function createTailRowEl(ev: TailEvent, key: string): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "tail-row";
  row.dataset.rowKey = key;
  const ts = document.createElement("span");
  ts.className = "tail-ts";
  ts.textContent = formatTime(ev.ts);
  const kind = document.createElement("span");
  kind.className = "tail-kind";
  kind.textContent = ev.kind ?? ev.tool ?? "event";
  const msg = document.createElement("span");
  msg.className = "tail-msg";
  msg.textContent = ev.summary ?? ev.title ?? "";
  row.append(ts, kind, msg);
  return row;
}

function patchTailSlot(slot: HTMLElement, events: TailEvent[], terminal: boolean) {
  if (events.length === 0) {
    const phase = normalizePhase(currentData.state, currentData.phase);
    const liveHint =
      currentData.waitingOn
      || (currentData.summary && !/^[\w .-]+ replied\.?$/i.test(currentData.summary.trim()) ? currentData.summary : null)
      || (phase === "queued"
        ? "Queued — waiting for agent to accept task…"
        : phase === "waking"
          ? "Waking agent session…"
          : "Waiting for activity…");
    const copyText = terminal
      ? (currentData.summary ?? currentData.output ?? "Flight finished.").slice(0, 600)
      : liveHint.slice(0, 300);
    const existingCopy =
      slot.childElementCount === 1 && slot.firstElementChild?.classList.contains("inspector-copy")
        ? (slot.firstElementChild as HTMLElement)
        : null;
    if (existingCopy) {
      if (existingCopy.textContent !== copyText) existingCopy.textContent = copyText;
    } else {
      slot.innerHTML = `<div class="inspector-copy">${escapeHtml(copyText)}</div>`;
    }
    return;
  }

  let tailEl = slot.querySelector<HTMLElement>("#flight-tail-list");
  if (!tailEl) {
    slot.innerHTML = `<div class="tail" id="flight-tail-list"></div>`;
    tailEl = slot.querySelector<HTMLElement>("#flight-tail-list")!;
  }

  const prevScrollTop = tailEl.scrollTop;
  const wasNearBottom = tailEl.scrollHeight - tailEl.scrollTop - tailEl.clientHeight < 20;
  const nextKeys = events.map(tailRowKey);
  const existingRows = Array.from(tailEl.children) as HTMLElement[];
  const existingKeys = existingRows.map((el) => el.dataset.rowKey ?? "");

  // Fast path: exact match (no DOM mutations).
  if (existingKeys.length === nextKeys.length && existingKeys.every((k, i) => k === nextKeys[i])) {
    return;
  }

  // Append-only fast path: existing rows are a prefix of nextKeys.
  const isAppendOnly =
    existingKeys.length > 0 &&
    existingKeys.length < nextKeys.length &&
    existingKeys.every((k, i) => k === nextKeys[i]);

  if (isAppendOnly) {
    const frag = document.createDocumentFragment();
    for (let i = existingKeys.length; i < events.length; i += 1) {
      frag.appendChild(createTailRowEl(events[i]!, nextKeys[i]!));
    }
    tailEl.appendChild(frag);
  } else {
    // Sliding window or replacement: drop leading shifted rows if suffix matches, else patch in place.
    let overlapStart = -1;
    if (existingKeys.length > 0 && nextKeys.length > 0) {
      for (let shift = 1; shift < existingKeys.length; shift += 1) {
        const remaining = existingKeys.length - shift;
        if (remaining <= nextKeys.length && existingKeys.slice(shift).every((k, i) => k === nextKeys[i])) {
          overlapStart = shift;
          break;
        }
      }
    }
    if (overlapStart > 0) {
      for (let i = 0; i < overlapStart; i += 1) {
        existingRows[i]?.remove();
      }
      const kept = existingKeys.length - overlapStart;
      const frag = document.createDocumentFragment();
      for (let i = kept; i < events.length; i += 1) {
        frag.appendChild(createTailRowEl(events[i]!, nextKeys[i]!));
      }
      tailEl.appendChild(frag);
    } else {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < events.length; i += 1) {
        frag.appendChild(createTailRowEl(events[i]!, nextKeys[i]!));
      }
      tailEl.replaceChildren(frag);
    }
  }

  tailEl.scrollTop = wasNearBottom ? tailEl.scrollHeight : prevScrollTop;
}

function updateHeadInPlace(
  headEl: HTMLElement,
  opts: {
    agent: string;
    harness: string | null;
    flightId: string | null;
    phase: string;
    tone: "ok" | "err" | "warn" | "run" | "muted";
    elapsed: string;
    terminal: boolean;
    canCancel: boolean;
    canFollow: boolean;
  },
) {
  const ident = headIdentity(opts.agent);
  const mark = headEl.querySelector<SVGElement>(".scout-mark");
  if (mark) {
    const nextCls =
      opts.tone === "run" || opts.tone === "warn"
        ? "scout-mark scout-mark-active"
        : opts.tone === "ok"
          ? "scout-mark scout-mark-ok"
          : opts.tone === "err"
            ? "scout-mark scout-mark-err"
            : "scout-mark";
    if (mark.getAttribute("class") !== nextCls) mark.setAttribute("class", nextCls);
  }
  const agentEl = headEl.querySelector<HTMLElement>("[data-head-agent]");
  if (agentEl) patchCopyChip(agentEl, ident.agentText, ident.agentFull, `${ident.agentFull} · click to copy`);

  const hostEl = headEl.querySelector<HTMLElement>("[data-head-host]");
  if (hostEl) {
    hostEl.hidden = !ident.hostText;
    patchCopyChip(hostEl, ident.hostText, ident.hostFull, ident.hostTitle);
    hostEl.classList.toggle("host-local", Boolean(currentData.hostIsLocal));
  }

  const harnessEl = headEl.querySelector<HTMLElement>("[data-head-harness]");
  if (harnessEl) {
    const h = opts.harness ?? "";
    harnessEl.hidden = !h;
    if (harnessEl.textContent !== h) harnessEl.textContent = h;
  }

  const showBtn = headEl.querySelector<HTMLButtonElement>("#btn-show");
  if (showBtn) {
    const url = showUrl();
    showBtn.hidden = !url;
    if (url && showBtn.title !== `Open ${url}`) showBtn.title = `Open ${url}`;
  }

  const stateCell = headEl.querySelector<HTMLElement>("[data-head-state]");
  if (stateCell) {
    const nextStateCls = `state-cell tone-${opts.tone}`;
    if (stateCell.className !== nextStateCls) stateCell.className = nextStateCls;
  }
  const dotEl = headEl.querySelector<HTMLElement>("[data-head-dot]");
  if (dotEl) {
    const nextDotCls = `dot dot-${opts.tone}`;
    if (dotEl.className !== nextDotCls) dotEl.className = nextDotCls;
  }
  const stateLabelEl = headEl.querySelector<HTMLElement>("[data-head-state-label]");
  const labelText = phaseLabel(opts.phase);
  if (stateLabelEl && stateLabelEl.textContent !== labelText) stateLabelEl.textContent = labelText;

  const elapsedEl = headEl.querySelector<HTMLElement>("#flight-elapsed");
  if (elapsedEl && elapsedEl.textContent !== opts.elapsed) elapsedEl.textContent = opts.elapsed;

  const collapseBtn = headEl.querySelector<HTMLButtonElement>("#btn-collapse-cancelled");
  if (collapseBtn) collapseBtn.hidden = opts.phase !== "cancelled";

  const cancelBtn = headEl.querySelector<HTMLButtonElement>("#btn-cancel");
  if (cancelBtn) {
    cancelBtn.hidden = !(opts.canCancel && !opts.terminal);
    const nextCancelText = cancelling ? "Cancelling…" : "Cancel";
    if (cancelBtn.textContent !== nextCancelText) cancelBtn.textContent = nextCancelText;
  }

  const followBtn = headEl.querySelector<HTMLButtonElement>("#btn-follow");
  if (followBtn) {
    followBtn.hidden = !opts.canFollow;
  }

  updateRefreshButtonInPlace();
}

function patchCopyChip(chip: HTMLElement, text: string, full: string, title: string) {
  if (chip.dataset.copying === "1") return;
  const val = chip.querySelector<HTMLElement>("[data-chip-val]");
  if (val && val.textContent !== text) val.textContent = text;
  if (chip.dataset.copy !== full) chip.dataset.copy = full;
  if (chip.title !== title) chip.title = title;
}

function wirePersistentHeadButtons(cardEl: HTMLElement) {
  wireCopyDelegation(cardEl);
  cardEl.querySelector("#btn-show")?.addEventListener("click", () => openShowLink());
  cardEl.querySelector("#btn-refresh")?.addEventListener("click", () => void pollOnce({ manual: true }));
  cardEl.querySelector("#btn-collapse-cancelled")?.addEventListener("click", () => {
    cancelledExpanded = false;
    render({ force: true, allowShrink: true });
  });
  cardEl.querySelector("#btn-cancel")?.addEventListener("click", () => void cancelCurrentFlight());
  cardEl.querySelector("#btn-follow")?.addEventListener("click", () => {
    const url = isSafeHttpUrl(currentData.followUrl) ? currentData.followUrl! : null;
    if (url) openFollowUrl(url);
  });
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
          <span class="agent" title="${escapeHtml(agent)}">${escapeHtml(headIdentity(agent).agentText)}</span>
          <span class="muted-dim" id="flight-elapsed">${escapeHtml(elapsed)}</span>
        </div>
        <div class="head-right">
          ${canFollow ? `<button class="btn btn-follow" id="btn-follow" type="button" title="Open in Scout">${iconExternal()}<span class="label-wide">Open in Scout</span></button>` : ""}
          <button class="btn btn-ghost" id="btn-expand-cancelled" type="button">Details</button>
        </div>
      </div>
    `;
    document.getElementById("btn-follow")?.addEventListener("click", () => {
      if (followUrl) openFollowUrl(followUrl);
    });
    document.getElementById("btn-expand-cancelled")?.addEventListener("click", () => {
      cancelledExpanded = true;
      render({ force: true, allowShrink: true });
    });
    scheduleSizeSync(true);
    return;
  }

  const dockHasText = followUpText.trim().length > 0;
  const dockBtnClass = `flight-dock-btn${dockHasText ? "" : " flight-dock-btn-idle"}`;
  const dockBtnHtml = `<span>${terminal ? "Continue" : "Follow up"}</span>${iconSend()}`;

  // Mount .flight-card shell once, then patch header, stepper, body slots, and dock in place.
  let cardEl = root.querySelector<HTMLElement>(".flight-card");
  if (!cardEl) {
    const ident = headIdentity(agent);
    root.innerHTML = `
      <div class="flight-card">
        <div class="flight-head">
          <div class="head-left">
            ${renderScoutMark(tone)}
            ${copyChipHtml({ value: ident.agentText, full: ident.agentFull, cls: "agent agent-chip", attr: "data-head-agent" })}
            <button class="id-chip host-chip${currentData.hostIsLocal ? " host-local" : ""}" type="button" data-head-host data-copy="${escapeHtml(ident.hostFull)}" title="${escapeHtml(ident.hostTitle)}"${ident.hostText ? "" : " hidden"}><span class="chip-val" data-chip-val>${escapeHtml(ident.hostText)}</span></button>
            <span class="meta-tag" data-head-harness${currentData.harness ? "" : " hidden"}>${escapeHtml(currentData.harness ?? "")}</span>
          </div>
          <div class="head-right">
            <span class="state-cell tone-${tone}" data-head-state>
              <span class="dot dot-${tone}" data-head-dot></span>
              <span data-head-state-label>${escapeHtml(phaseLabel(phase))}</span>
            </span>
            <span class="elapsed" id="flight-elapsed">${escapeHtml(elapsed)}</span>
            <button class="btn btn-ghost" id="btn-collapse-cancelled" type="button"${phase === "cancelled" ? "" : " hidden"}>Minimize</button>
            <button class="btn btn-ghost btn-cancel" id="btn-cancel" type="button"${currentData.canCancel && !terminal ? "" : " hidden"}>${cancelling ? "Cancelling…" : "Cancel"}</button>
            <button class="btn btn-ghost btn-icon-only btn-refresh${manualRefreshing ? " btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh"${manualRefreshing ? ' aria-busy="true"' : ""}>${iconRefresh(refreshSpinning)}</button>
            <button class="btn btn-ghost btn-icon-only btn-show" id="btn-show" type="button" title="${escapeHtml(showUrl() ? `Open ${showUrl()}` : "")}" aria-label="Open in Scout"${showUrl() ? "" : " hidden"}>${iconExternal()}</button>
            <button class="btn btn-follow" id="btn-follow" type="button" title="Open full Work page in Scout"${canFollow ? "" : " hidden"}>${iconExternal()}<span class="label-wide" data-follow-label>Open in Scout</span></button>
          </div>
        </div>
        <div data-slot="ids" hidden></div>
        <div data-stepper-slot data-phase="${escapeHtml(phase)}">${renderStepper(phase)}</div>
        <div data-slot="tabs"></div>
        <div class="flight-body">
          <div data-slot="prompt" hidden></div>
          <div data-slot="waiting" hidden></div>
          <div data-slot="error" hidden></div>
          <div data-slot="notice" hidden></div>
          <div data-slot="swarm" hidden></div>
          <div data-slot="tail-filter" hidden></div>
          <div data-slot="tail"></div>
          <div data-slot="summary" hidden></div>
          <div data-slot="artifacts" hidden></div>
          <div data-slot="meta" hidden></div>
          <div data-slot="preview" hidden></div>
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
                <button class="${dockBtnClass}" id="followup-submit" type="submit">${dockBtnHtml}</button>
              </form>`
            : ""
        }
      </div>
    `;
    cardEl = root.querySelector<HTMLElement>(".flight-card")!;
    wirePersistentHeadButtons(cardEl);
    wireFollowupDock();
  } else {
    const headEl = cardEl.querySelector<HTMLElement>(".flight-head");
    if (headEl) {
      updateHeadInPlace(headEl, {
        agent,
        harness: currentData.harness ?? null,
        flightId: currentFlightId,
        phase,
        tone,
        elapsed,
        terminal,
        canCancel: Boolean(currentData.canCancel),
        canFollow,
      });
    }

    const stepperWrap = cardEl.querySelector<HTMLElement>("[data-stepper-slot]");
    if (stepperWrap && stepperWrap.dataset.phase !== phase) {
      stepperWrap.innerHTML = renderStepper(phase);
      stepperWrap.dataset.phase = phase;
    }

    const existingDock = cardEl.querySelector<HTMLFormElement>("#followup-form");
    const wantDock = Boolean(canMessage && currentFlightId);
    if (wantDock && !existingDock) {
      const dock = document.createElement("form");
      dock.className = "flight-dock";
      dock.id = "followup-form";
      dock.innerHTML = `
        <input class="flight-dock-input" id="followup-input" type="text" value="${escapeHtml(followUpText)}" placeholder="${terminal ? "Continue this Scout task…" : "Send a follow-up to this flight…"}" />
        <button class="${dockBtnClass}" id="followup-submit" type="submit">${dockBtnHtml}</button>
      `;
      cardEl.appendChild(dock);
      wireFollowupDock();
    } else if (!wantDock && existingDock) {
      existingDock.remove();
    } else if (existingDock) {
      const inputEl = existingDock.querySelector<HTMLInputElement>("#followup-input");
      const submitEl = existingDock.querySelector<HTMLButtonElement>("#followup-submit");
      const nextPlaceholder = terminal ? "Continue this Scout task…" : "Send a follow-up to this flight…";
      if (inputEl && inputEl.placeholder !== nextPlaceholder) inputEl.placeholder = nextPlaceholder;
      if (submitEl) {
        if (submitEl.className !== dockBtnClass) submitEl.className = dockBtnClass;
        const nextBtnLabel = terminal ? "Continue" : "Follow up";
        const spanEl = submitEl.querySelector("span");
        if (spanEl && spanEl.textContent !== nextBtnLabel) spanEl.textContent = nextBtnLabel;
      }
    }
  }

  // Patch each body slot independently so open drawers, iframes, previews, and tail rows never flicker.
  const idsSlot = cardEl.querySelector<HTMLElement>('[data-slot="ids"]');
  if (idsSlot) {
    const idsHtml = renderIdsRow();
    if (idsSlot.dataset.slotKey !== idsHtml) {
      idsSlot.dataset.slotKey = idsHtml;
      idsSlot.hidden = !idsHtml;
      idsSlot.innerHTML = idsHtml;
      idsSlot.querySelector("#btn-prompt-toggle")?.addEventListener("click", () => {
        promptExpanded = !promptExpanded;
        render({ force: true, allowShrink: true });
      });
    }
  }

  const promptSlot = cardEl.querySelector<HTMLElement>('[data-slot="prompt"]');
  if (promptSlot) {
    const showPrompt = Boolean(promptExpanded && currentData.prompt);
    const promptKey = showPrompt ? currentData.prompt! : "";
    if (promptSlot.dataset.slotKey !== promptKey) {
      promptSlot.dataset.slotKey = promptKey;
      promptSlot.hidden = !showPrompt;
      promptSlot.innerHTML = showPrompt ? renderPromptBox(currentData.prompt!) : "";
    }
  }

  const tabsSlot = cardEl.querySelector<HTMLElement>('[data-slot="tabs"]');
  if (tabsSlot) {
    const tabsHtml = renderWorkTabs();
    if (tabsSlot.dataset.slotKey !== tabsHtml) {
      tabsSlot.dataset.slotKey = tabsHtml;
      tabsSlot.innerHTML = tabsHtml;
      for (const btn of Array.from(tabsSlot.querySelectorAll<HTMLButtonElement>("[data-work-tab]"))) {
        btn.addEventListener("click", () => {
          const nextTab = btn.dataset.workTab as WorkTabId | undefined;
          if (!nextTab || nextTab === activeTab) return;
          activeTab = nextTab;
          render({ force: true, allowShrink: true });
        });
      }
    }
  }

  const waitingSlot = cardEl.querySelector<HTMLElement>('[data-slot="waiting"]');
  if (waitingSlot) {
    const waitText = !terminal && currentData.waitingOn ? currentData.waitingOn : "";
    if (waitingSlot.dataset.slotKey !== waitText) {
      waitingSlot.dataset.slotKey = waitText;
      waitingSlot.hidden = !waitText;
      waitingSlot.innerHTML = waitText
        ? `<div class="waiting-strip"><span class="dot dot-warn"></span><span>${escapeHtml(waitText)}</span></div>`
        : "";
    }
  }

  const errorSlot = cardEl.querySelector<HTMLElement>('[data-slot="error"]');
  if (errorSlot) {
    const errorKey = errText ? `${phase === "cancelled" ? "c" : "e"}:${errText}` : "";
    if (errorSlot.dataset.slotKey !== errorKey) {
      errorSlot.dataset.slotKey = errorKey;
      errorSlot.hidden = !errText;
      errorSlot.innerHTML = errText
        ? phase === "cancelled"
          ? `<div class="inspector-copy">${escapeHtml(errText)}</div>`
          : `<div class="err-quote">${escapeHtml(errText)}</div>`
        : "";
    }
  }

  const noticeSlot = cardEl.querySelector<HTMLElement>('[data-slot="notice"]');
  if (noticeSlot) {
    const noticeKey = actionNotice ?? pollError ?? "";
    if (noticeSlot.dataset.slotKey !== noticeKey) {
      noticeSlot.dataset.slotKey = noticeKey;
      noticeSlot.hidden = !noticeKey;
      noticeSlot.innerHTML = noticeKey ? `<div class="info-strip"><span>${escapeHtml(noticeKey)}</span></div>` : "";
    }
  }

  const swarmSlot = cardEl.querySelector<HTMLElement>('[data-slot="swarm"]');
  if (swarmSlot) {
    const showSwarm = activeTab === "swarm";
    const swarmHtml = showSwarm ? renderSwarmPane() : "";
    if (swarmSlot.dataset.slotKey !== swarmHtml) {
      swarmSlot.dataset.slotKey = swarmHtml;
      swarmSlot.hidden = !showSwarm;
      swarmSlot.innerHTML = swarmHtml;
      for (const btn of Array.from(swarmSlot.querySelectorAll<HTMLButtonElement>("[data-swarm-flight]"))) {
        btn.addEventListener("click", () => {
          const targetFlight = btn.dataset.swarmFlight?.trim();
          if (!targetFlight) return;
          selectedMemberFlightId = targetFlight;
          activeTab = "tail";
          render({ force: true, allowShrink: true });
          void pollOnce({ manual: true });
        });
      }
    }
  }

  const tailFilterSlot = cardEl.querySelector<HTMLElement>('[data-slot="tail-filter"]');
  if (tailFilterSlot) {
    const filterHtml = activeTab === "tail" ? renderTailFilterBar() : "";
    if (tailFilterSlot.dataset.slotKey !== filterHtml) {
      tailFilterSlot.dataset.slotKey = filterHtml;
      tailFilterSlot.hidden = !filterHtml;
      tailFilterSlot.innerHTML = filterHtml;
      for (const btn of Array.from(tailFilterSlot.querySelectorAll<HTMLButtonElement>("[data-tail-member]"))) {
        btn.addEventListener("click", () => {
          const targetFlight = btn.dataset.tailMember?.trim();
          if (!targetFlight || targetFlight === selectedMemberFlightId) return;
          selectedMemberFlightId = targetFlight;
          render({ force: true, allowShrink: true });
          void pollOnce({ manual: true });
        });
      }
    }
  }

  const tailSlot = cardEl.querySelector<HTMLElement>('[data-slot="tail"]');
  if (tailSlot) {
    const showTail = activeTab === "overview" || activeTab === "tail";
    tailSlot.hidden = !showTail;
    if (showTail) {
      const visibleEvents = activeTab === "overview" ? events.slice(-6) : events;
      patchTailSlot(tailSlot, visibleEvents, terminal);
    }
  }

  const summarySlot = cardEl.querySelector<HTMLElement>('[data-slot="summary"]');
  if (summarySlot) {
    const summaryText =
      activeTab === "overview" && terminal && (currentData.summary || currentData.output) && events.length > 0
        ? (currentData.summary || currentData.output || "").slice(0, 600)
        : "";
    if (summarySlot.dataset.slotKey !== summaryText) {
      summarySlot.dataset.slotKey = summaryText;
      summarySlot.hidden = !summaryText;
      summarySlot.innerHTML = summaryText ? `<div class="inspector-copy">${escapeHtml(summaryText)}</div>` : "";
    }
  }

  const artifactsSlot = cardEl.querySelector<HTMLElement>('[data-slot="artifacts"]');
  if (artifactsSlot) {
    const showArtifacts = activeTab === "artifacts";
    const artifactsHtml = showArtifacts ? renderArtifactsPane() : "";
    if (artifactsSlot.dataset.slotKey !== artifactsHtml) {
      artifactsSlot.dataset.slotKey = artifactsHtml;
      artifactsSlot.hidden = !showArtifacts;
      artifactsSlot.innerHTML = artifactsHtml;
      const eff = getEffectiveArtifacts();
      for (const btn of Array.from(artifactsSlot.querySelectorAll<HTMLButtonElement>("[data-artifact-idx]"))) {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.artifactIdx);
          const item = eff[idx];
          if (item?.path) void loadFilePreview(item.path);
        });
      }
    }
  }

  const metaSlot = cardEl.querySelector<HTMLElement>('[data-slot="meta"]');
  if (metaSlot) {
    const showMeta = activeTab === "overview" && (files.length > 0 || (canContext && terminal));
    const metaKey = showMeta ? JSON.stringify([files, activePreview?.path ?? "", canContext]) : "";
    if (metaSlot.dataset.slotKey !== metaKey) {
      metaSlot.dataset.slotKey = metaKey;
      metaSlot.hidden = !showMeta;
      metaSlot.innerHTML = showMeta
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
        : "";
      metaSlot.querySelector("#btn-attach")?.addEventListener("click", () => {
        const currentPhase = normalizePhase(currentData.state, currentData.phase);
        const text = `[Scout ${currentFlightId ?? ""} (${currentPhase})] ${currentData.summary ?? currentData.output ?? ""}`.trim();
        void app.updateModelContext({ content: [{ type: "text", text }] });
        actionNotice = "Attached summary to your next message.";
        render({ force: true });
      });
      for (const btn of Array.from(metaSlot.querySelectorAll<HTMLButtonElement>("[data-file-idx]"))) {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.fileIdx);
          const filePath = (currentData.files ?? [])[idx];
          if (filePath) void loadFilePreview(filePath);
        });
      }
    }
  }

  const previewSlot = cardEl.querySelector<HTMLElement>('[data-slot="preview"]');
  if (previewSlot) {
    const previewKey = previewLoadingPath
      ? `loading:${previewLoadingPath}`
      : activePreview
        ? `${activePreview.path}:${activePreview.ok}:${activePreview.kind}:${activePreview.size}`
        : "";
    if (previewSlot.dataset.slotKey !== previewKey) {
      previewSlot.dataset.slotKey = previewKey;
      previewSlot.hidden = !previewKey;
      previewSlot.innerHTML = previewKey ? renderPreviewBox() : "";
      previewSlot.querySelector("#btn-close-preview")?.addEventListener("click", () => {
        activePreview = null;
        render({ force: true, allowShrink: true });
      });
      previewSlot.querySelector("#btn-open-tab")?.addEventListener("click", () => {
        if (activePreview?.path) openFileInTab(activePreview.path);
      });
    }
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

async function fetchLiveSnapshot(): Promise<unknown> {
  const wantWorkSnapshot = Boolean(
    currentData.workId
    || currentData.topology?.isSwarm
    || activeTab === "swarm"
    || activeTab === "artifacts"
    || selectedMemberFlightId,
  );
  if (wantWorkSnapshot) {
    try {
      const workRes = await app.callServerTool({
        name: "scout_work_snapshot",
        arguments: {
          ...(currentData.workId ? { workId: currentData.workId } : {}),
          ...(currentFlightId ? { flightId: currentFlightId } : {}),
          ...(selectedMemberFlightId ? { selectedFlightId: selectedMemberFlightId } : {}),
          limit: 24,
        },
      });
      if (!(workRes as { isError?: boolean })?.isError) {
        return workRes;
      }
    } catch {
      // Fall back to scout_flight_tail when connected to an older server.
    }
  }
  const res = await app.callServerTool({
    name: "scout_flight_tail",
    arguments: { flightId: selectedMemberFlightId ?? currentFlightId!, limit: 24 },
  });
  if ((res as { isError?: boolean })?.isError) {
    throw new Error("scout_flight_tail returned an error");
  }
  return res;
}

async function pollOnce(options: { manual?: boolean } = {}) {
  if (!currentFlightId || polling) return;
  polling = true;
  lastPollAt = Date.now();
  if (options.manual) {
    manualRefreshing = true;
    unchangedPolls = 0;
    consecutiveErrors = 0;
    pollError = null;
    updateRefreshButtonInPlace();
  }
  const beforeSig = stateSignature();
  try {
    const res = await fetchLiveSnapshot();
    currentData = { ...currentData, ...extractFromToolResult(res) };
    consecutiveErrors = 0;
    pollError = null;
    const done = isPollingDone();
    if (done) {
      stopPolling();
    }
    const afterSig = stateSignature();
    if (afterSig === beforeSig) {
      unchangedPolls += 1;
      updateElapsedInPlace();
      if (done) {
        scheduleSizeSync(true);
      }
    } else {
      unchangedPolls = 0;
      render({ allowShrink: done });
    }
  } catch {
    consecutiveErrors += 1;
    if (consecutiveErrors >= 2) {
      pollError = "Live updates temporarily unavailable — retrying…";
      render({ allowShrink: false });
    }
  } finally {
    polling = false;
    if (manualRefreshing) {
      manualRefreshing = false;
      updateRefreshButtonInPlace();
    }
  }
}

function hasNonTerminalSwarmMember(): boolean {
  const topology = currentData.topology;
  if (!topology) return false;
  if (topology.activeCount > 0 || topology.waitingCount > 0) return true;
  return topology.members.some((member) => !member.terminal);
}

function isPollingDone(): boolean {
  const terminal = isTerminal(currentData.state, currentData.phase);
  return terminal && !hasNonTerminalSwarmMember();
}

function scheduleNextPoll() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!currentFlightId || isPollingDone()) {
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
    if (document.hidden || !currentFlightId || isPollingDone()) return;
    await pollOnce();
    if (currentFlightId && !isPollingDone() && !document.hidden) {
      scheduleNextPoll();
    }
  }, delay);
}

function startPolling() {
  stopPolling();
  if (!currentFlightId || isPollingDone()) return;
  pollingStartedAt = Date.now();
  unchangedPolls = 0;
  consecutiveErrors = 0;
  scheduleNextPoll();
  elapsedTimer = window.setInterval(() => {
    if (!document.hidden && !isTerminal(currentData.state, currentData.phase)) {
      updateElapsedInPlace();
    }
  }, 1_000);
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

window.addEventListener("resize", () => {
  scheduleSizeSync(true);
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    return;
  }
  if (!currentFlightId || isPollingDone()) return;
  const elapsedSinceLast = Date.now() - lastPollAt;
  if (elapsedSinceLast >= POLL_MIN_RESUME_GAP_MS) {
    void pollOnce().then(() => {
      if (currentFlightId && !isPollingDone() && !document.hidden) {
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
    prompt: pickPrompt(a.body, currentData.prompt),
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
  const terminal = isTerminal(currentData.state, currentData.phase);
  if (currentFlightId && !terminal) {
    startPolling();
  } else {
    stopPolling();
  }
  // Hydrate immediately so queued/active flights surface broker lifecycle milestones
  // and swarm topology right away, and start polling if hydration discovers active/waiting siblings.
  if (currentFlightId && !hydrated) {
    hydrated = true;
    void pollOnce().then(() => {
      if (currentFlightId && !isPollingDone() && pollTimer === null && !document.hidden) {
        startPolling();
      }
    });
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

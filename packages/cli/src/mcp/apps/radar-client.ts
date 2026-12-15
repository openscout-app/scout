import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";
import {
  extractRadarSessions,
  formatRadarAge,
  pathBasename,
  sessionHeadline,
  sessionLabel,
  sessionRef,
  sessionState,
  type MeshMachine,
  type RadarSession,
} from "./radar-normalize";
import { avatar, branchTag, dot, esc, hostTag, refreshButton, segRail } from "./ui-kit";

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

const BRIEF_SCHEMA = "scout.session-brief/v1";

function isBriefPayload(sc: Record<string, any>): boolean {
  if (sc.schema === BRIEF_SCHEMA) return true;
  // Older producers: a single session with a goal field (string or null) and no list.
  return "goal" in sc && !Array.isArray(sc.sessions) && !Array.isArray(sc.machines) && !Array.isArray(sc.workingNow);
}

/** Flattens a `scout.session-brief/v1` payload into the fields the brief block renders. */
function normalizeBrief(sc: Record<string, any>): SessionBrief {
  const identity = sc.identity && typeof sc.identity === "object" ? sc.identity : {};
  const workspace = sc.workspace && typeof sc.workspace === "object" ? sc.workspace : {};
  const activity = sc.activity && typeof sc.activity === "object" ? sc.activity : {};
  const ref = sc.ref
    ?? (identity.nodeId && identity.harness && identity.nativeSessionId
      ? `${identity.nodeId}/${identity.harness}/${identity.nativeSessionId}`
      : identity.nativeSessionId);
  return {
    ref,
    harness: sc.harness ?? identity.harness,
    nodeId: sc.nodeId ?? identity.nodeId,
    state: typeof sc.state === "string" ? sc.state : activity.state,
    repo: sc.repo ?? workspace.repoName ?? workspace.repoRoot ?? sc.cwd ?? undefined,
    branch: sc.branch ?? workspace.branch ?? undefined,
    goal: sc.goal ?? undefined,
    latestIntent: sc.latestIntent ?? undefined,
    blockers: Array.isArray(sc.blockers) ? sc.blockers : [],
    touchedFiles: Array.isArray(sc.touchedFiles)
      ? sc.touchedFiles.map((f: any) => (typeof f === "string" ? f : f?.path)).filter((f: unknown): f is string => typeof f === "string")
      : [],
    recentActions: Array.isArray(sc.recentActions)
      ? sc.recentActions.map((a: any) => (typeof a === "string" ? a : { kind: a?.kind, tool: a?.tool, summary: a?.target ? `${a.tool ?? ""} ${a.target}`.trim() : a?.tool, ts: a?.at ?? undefined }))
      : [],
  };
}

function resultError(result: any): string | null {
  if (!result?.isError) return null;
  const text = Array.isArray(result.content) ? result.content.find((c: any) => c?.type === "text")?.text : null;
  return typeof text === "string" && text.trim() ? text.trim().slice(0, 300) : "Scout could not read this session.";
}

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

function toneForState(state: string): "ok" | "run" | "warn" | "err" | "muted" {
  const s = state.toLowerCase();
  if (s.includes("wait") || s.includes("block") || s.includes("approval") || s.includes("need")) return "warn";
  if (s.includes("work") || s.includes("run") || s.includes("active") || s.includes("streaming")) return "run";
  if (s.includes("fail") || s.includes("err") || s.includes("offline") || s.includes("unreach")) return "err";
  if (s.includes("done") || s.includes("complete") || s.includes("online") || s.includes("ready")) return "ok";
  return "muted";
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
    if (res.isError || !sc) throw new Error("No radar data");
    notice = null;
    peekCache.clear();
    expandedRef = null;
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
    const err = resultError(res);
    if (err) notice = err;
    const sc = (res as any)?.structuredContent;
    if (!err && sc && typeof sc === "object") peekCache.set(ref, normalizeBrief(sc));
  } catch {
    notice = "Unable to read that session's brief.";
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
  const repo = brief.repo ? pathBasename(brief.repo) : "";
  return `
    <div class="inspector brief">
      <div class="kv-grid">
        ${brief.goal ? `<span class="kv-k">Goal</span><span class="kv-v kv-prose">${esc(brief.goal)}</span>` : ""}
        ${brief.latestIntent ? `<span class="kv-k">Latest</span><span class="kv-v kv-prose">${esc(brief.latestIntent)}</span>` : ""}
        ${repo || brief.branch ? `<span class="kv-k">Repo</span><span class="kv-v"><span class="tag-row">${repo ? `<span>${esc(repo)}</span>` : ""}${branchTag(brief.branch)}</span></span>` : ""}
        ${brief.harness || brief.nodeId ? `<span class="kv-k">Runs</span><span class="kv-v"><span class="tag-row">${brief.harness ? `<span>${esc(brief.harness)}</span>` : ""}${hostTag(brief.nodeId ?? "")}</span></span>` : ""}
        <span class="kv-k">Ref</span><span class="kv-v">${esc(ref)}</span>
      </div>
      ${blockers.length ? `<div class="err-quote">${blockers.map((b) => `• ${esc(b)}`).join("\n")}</div>` : ""}
      ${
        files.length
          ? `<div class="files">
              ${files.slice(0, 8).map((f) => `<button class="pill" data-open-file="${esc(f)}" type="button" title="${esc(f)}">${esc(pathBasename(f))}</button>`).join("")}
              ${files.length > 8 ? `<span class="muted-dim">+${files.length - 8}</span>` : ""}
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
      ${
        canContext || canMessage
          ? `<div class="inline-actions">
              ${canContext ? `<button class="btn" data-attach-ref="${esc(ref)}" type="button">Attach brief</button>` : ""}
              ${canMessage ? `<button class="btn btn-ghost" data-nudge-ref="${esc(ref)}" type="button">Ask in chat</button>` : ""}
            </div>`
          : ""
      }
    </div>
  `;
}

const GROUP_TONE: Record<string, { tone: string; cls: string }> = {
  "Waiting on Operator": { tone: "warn", cls: "radar-group-waiting" },
  "Working Now": { tone: "run", cls: "radar-group-working" },
  "Recent Sessions": { tone: "muted", cls: "radar-group-recent" },
};

function renderSessionRows(title: string, list: RadarSession[], canContext: boolean, canMessage: boolean): string {
  if (!list.length) return "";
  return `
    <div class="section radar-group ${GROUP_TONE[title]?.cls ?? ""}">
      <div class="sec-bar"><span class="sec-head sec-head-dot">${dot(GROUP_TONE[title]?.tone ?? "muted", title === "Working Now")}${esc(title)}</span><span class="muted-dim">${list.length}</span></div>
      <div class="ledger-rule"></div>
      ${list
        .map((s) => {
          const ref = sessionRef(s);
          const st = sessionState(s);
          const tone = toneForState(st);
          const label = sessionLabel(s);
          const host = s.machine || s.host || s.nodeId || "";
          const headline = sessionHeadline(s);
          const isOpen = expandedRef === ref;
          const brief = peekCache.get(ref);
          const live = tone === "run";
          return `
            <div class="ledger-row ledger-row-radar ${isOpen ? "selected" : ""}" data-peek-ref="${esc(ref)}" data-peek-host="${esc(host)}" role="button" tabindex="0" aria-expanded="${isOpen}">
              <div class="cell-primary">
                <svg class="chev ${isOpen ? "chev-open" : ""}" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" stroke="currentColor" stroke-width="1.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
                ${dot(tone, live)}
                <span class="row-label" title="${esc(ref)}">${esc(label)}</span>
              </div>
              <div class="radar-row-main">
                <span class="row-sub" title="${esc(headline)}">${esc(headline)}</span>
                ${host || s.branch ? `<span class="tag-row">${hostTag(host)}${branchTag(s.branch ?? undefined)}</span>` : ""}
              </div>
              <span class="muted-dim col-r" title="${live ? "active" : "last activity"}">${esc(formatRadarAge(s.updatedAt ?? s.lastActivityAt, s.ageSeconds))}</span>
            </div>
            ${
              isOpen
                ? peekLoadingRef === ref
                  ? `<div class="inspector brief"><div class="empty">Loading session brief…</div></div>`
                  : renderBriefBlock(
                      brief ?? {
                        ref,
                        harness: s.harness,
                        nodeId: host || undefined,
                        repo: s.repo || s.project,
                        branch: s.branch ?? undefined,
                        goal: (s.goal || s.headline || s.title) ?? undefined,
                        latestIntent: s.latestIntent ?? undefined,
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
          const name = m.host || m.name || m.hostName || m.nodeId || m.id || "host";
          const online = m.reachable !== false && m.online !== false && m.status !== "unavailable" && !m.reason;
          const tone = online ? "ok" : "err";
          const projects = (m.projects ?? []).slice(0, 6);
          return `
            <div class="host-card">
              <div class="head">
                <div class="head-left">
                  ${avatar(name, "avatar-sm")}
                  <span class="agent">${esc(name)}</span>
                  ${m.local || m.isLocal ? `<span class="host-tag host-tag-local">local</span>` : ""}
                  <span class="state-cell tone-${tone}">${dot(tone)}<span class="muted-dim">${esc(online ? (m.status || "online") : (m.reason || "unreachable"))}${typeof m.activeCount === "number" && m.activeCount > 0 ? ` · ${m.activeCount} active` : ""}</span></span>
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
                          const label = typeof p === "string" ? pathBasename(p) : (p.name || pathBasename(path));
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

  const isSingleBrief = mode === "brief";
  const { waiting, working, recent } = extractRadarSessions(rawData);
  const machines = extractMachines(rawData);
  const totalSessions = waiting.length + working.length + recent.length;

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          ${working.length ? dot("run", true) : waiting.length ? dot("warn") : ""}
          <span class="title">Scout Radar</span>
          <span class="head-sub">${isSingleBrief ? "brief" : `${working.length ? `${working.length} live · ` : ""}${totalSessions} sessions${machines.length ? ` · ${machines.length} hosts` : ""}`}</span>
        </div>
        <div class="head-right">
          ${segRail([
            { key: "local", label: "Local", active: mode === "local", attr: "data-mode" },
            { key: "fleet", label: "Fleet", active: mode === "fleet", attr: "data-mode" },
            { key: "hosts", label: "Hosts", active: mode === "hosts", count: machines.length || undefined, attr: "data-mode" },
          ])}
          ${refreshButton(loading)}
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          isSingleBrief
            ? renderBriefBlock(normalizeBrief(rawData), canContext, canMessage)
            : mode === "hosts"
              ? renderMachines(machines, canContext, canMessage)
              : `
                ${renderSessionRows("Waiting on Operator", waiting, canContext, canMessage)}
                ${renderSessionRows("Working Now", working, canContext, canMessage)}
                ${renderSessionRows("Recent Sessions", recent, canContext, canMessage)}
                ${!totalSessions && !loading && !notice ? `<div class="empty">No sessions in this window. Run a Codex task locally, then refresh. You can also review a plan in Scout Canvas.</div>` : ""}
                ${machines.length > 0 && mode === "fleet" ? renderMachines(machines, canContext, canMessage) : ""}
              `
        }
      </div>

      ${
        canMessage
          ? `<form class="flight-dock" id="dock-form">
              <input class="flight-dock-input" id="dock-input" type="text" value="${esc(nudgeDraft)}" placeholder="Ask about these sessions…" />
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
    const toggle = () => {
      const ref = row.dataset.peekRef;
      if (ref) void togglePeek(ref, row.dataset.peekHost || undefined).then(() => {
        root.querySelector<HTMLElement>(`[data-peek-ref="${CSS.escape(ref)}"]`)?.focus({ preventScroll: true });
      });
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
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
      attachContext(`Project path: ${p}`, `Attached ${pathBasename(p)}.`);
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
  const err = resultError(result);
  if (err) {
    // A failed tool call is not an empty radar: show why and keep prior data.
    notice = err;
    render();
    return;
  }
  notice = null;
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
  } else if (isBriefPayload(sc)) {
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

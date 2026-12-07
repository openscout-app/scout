import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";

type WindowItem = {
  windowId?: number;
  pid?: number;
  app?: string;
  bundleId?: string;
  display?: number;
  bounds?: { x: number; y: number; width: number; height: number };
};

type DisplayItem = {
  index?: number;
  id?: number;
  name?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  width?: number;
  height?: number;
};

type PreviewData = {
  ok?: boolean;
  path?: string;
  name?: string;
  kind?: string;
  size?: number;
  dataUri?: string;
};

type PinTarget = {
  pctX: number;
  pctY: number;
  pxX: number;
  pxY: number;
};

const app = new App({ name: "Scout Computer Viewport", version: "0.4.0" }, {});

let data: Record<string, any> = {};
let pin: PinTarget | null = null;
let loading = false;
let notice: string | null = null;

function esc(text: string): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function activeLeaseFrom(sc: Record<string, any>): Record<string, any> | null {
  const ds = sc.driveStatus ?? sc.status?.drive ?? sc.status;
  if (ds?.active && typeof ds.active === "object") return ds.active;
  if (ds?.activeLease && typeof ds.activeLease === "object") return ds.activeLease;
  if (Array.isArray(ds?.leases)) {
    return ds.leases.find((l: any) => l?.active || l?.state === "active") ?? null;
  }
  return null;
}

async function refresh() {
  loading = true;
  notice = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_viewport_snapshot",
      arguments: {
        ...(typeof data.capturePath === "string" ? { path: data.capturePath } : {}),
        includeWindows: true,
      },
    });
    const sc = (res as any)?.structuredContent;
    if (sc && typeof sc === "object") {
      data = { ...data, ...sc };
    }
  } catch {
    notice = "Unable to refresh desktop state.";
  } finally {
    loading = false;
    render();
  }
}

async function runControl(action: "pip" | "release" | "undo_wm") {
  notice = null;
  const lease = activeLeaseFrom(data);
  try {
    const res = await app.callServerTool({
      name: "scout_viewport_control",
      arguments: {
        action,
        ...(lease?.leaseId || lease?.id ? { leaseId: String(lease.leaseId ?? lease.id) } : {}),
      },
    });
    const sc = (res as any)?.structuredContent;
    notice = String(sc?.detail ?? `Action ${action} completed.`);
    await refresh();
  } catch {
    notice = `Action ${action} failed.`;
    render();
  }
}

function renderStageMap(displays: DisplayItem[], windows: WindowItem[]): string {
  if (!windows.length) return "";
  // Compute bounding box across displays or windows
  const boxes = [
    ...displays.map((d) => d.bounds ?? { x: 0, y: 0, width: d.width ?? 1440, height: d.height ?? 900 }),
    ...windows.map((w) => w.bounds).filter((b): b is { x: number; y: number; width: number; height: number } => Boolean(b)),
  ];
  if (!boxes.length) return "";
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + Math.max(1, b.width)));
  const maxY = Math.max(...boxes.map((b) => b.y + Math.max(1, b.height)));
  const totalW = Math.max(1, maxX - minX);
  const totalH = Math.max(1, maxY - minY);
  const svgW = 560;
  const svgH = Math.max(140, Math.min(260, Math.round((totalH / totalW) * svgW)));
  const scale = Math.min((svgW - 16) / totalW, (svgH - 16) / totalH);
  const tx = (x: number) => 8 + (x - minX) * scale;
  const ty = (y: number) => 8 + (y - minY) * scale;

  return `
    <div class="section">
      <div class="sec-bar">
        <span class="sec-head">Window Stage</span>
        <span class="muted-dim">${windows.length} windows</span>
      </div>
      <div class="stage-canvas">
        <svg viewBox="0 0 ${svgW} ${svgH}" width="100%" height="${svgH}" preserveAspectRatio="xMidYMid meet">
          ${displays
            .map((d, i) => {
              const b = d.bounds ?? { x: 0, y: 0, width: d.width ?? 1440, height: d.height ?? 900 };
              return `<rect x="${tx(b.x)}" y="${ty(b.y)}" width="${Math.max(4, b.width * scale)}" height="${Math.max(4, b.height * scale)}" rx="4" fill="var(--s-bg)" stroke="var(--s-line-strong)" stroke-dasharray="3 3" /><text x="${tx(b.x) + 6}" y="${ty(b.y) + 13}" fill="var(--s-ink-3)" font-size="9.5" font-family="var(--s-mono)">Display ${d.index ?? i}</text>`;
            })
            .join("")}
          ${[...windows]
            .reverse()
            .map((w, idx) => {
              const b = w.bounds;
              if (!b) return "";
              const rx = tx(b.x);
              const ry = ty(b.y);
              const rw = Math.max(12, b.width * scale);
              const rh = Math.max(12, b.height * scale);
              const isFront = idx === windows.length - 1;
              return `
                <g class="stage-win">
                  <rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="3" fill="var(--s-surface)" fill-opacity="0.88" stroke="${isFront ? "var(--s-accent)" : "var(--s-line-strong)"}" stroke-width="${isFront ? 1.4 : 1}" />
                  <text x="${rx + 5}" y="${ry + 13}" fill="var(--s-ink-1)" font-size="9.5" font-family="var(--s-sans)">${esc((w.app || w.bundleId || `#${w.windowId}`).slice(0, 22))}</text>
                </g>
              `;
            })
            .join("")}
        </svg>
      </div>
      <div class="files" style="margin-top: 6px;">
        ${windows
          .slice(0, 10)
          .map((w) => `<button class="pill" data-attach-win="${esc(`${w.app || w.bundleId} (windowId=${w.windowId}, bundleId=${w.bundleId})`)}" type="button">${esc(w.app || w.bundleId || `#${w.windowId}`)}</button>`)
          .join("")}
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);

  const preview = data.preview as PreviewData | undefined;
  const lease = activeLeaseFrom(data);
  const windows: WindowItem[] = Array.isArray(data.windows) ? data.windows : [];
  const displays: DisplayItem[] = Array.isArray(data.displays) ? data.displays : [];
  const status = data.status as Record<string, any> | undefined;
  const available = status ? status.available !== false : true;
  const bundleLabel = typeof data.bundleId === "string" ? data.bundleId : (lease?.targets?.[0] ?? "");

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          <span class="dot dot-${lease ? "run" : available ? "ok" : "err"}"></span>
          <span class="title">Scout Computer</span>
          ${bundleLabel ? `<span class="meta-tag">${esc(bundleLabel)}</span>` : ""}
        </div>
        <div class="head-right">
          ${lease ? `<button class="btn btn-ghost" id="btn-pip" type="button">PiP</button><button class="btn btn-ghost" id="btn-release" type="button">Release</button>` : ""}
          ${windows.length ? `<button class="btn btn-ghost" id="btn-undo" type="button">Undo WM</button>` : ""}
          <button class="btn btn-ghost btn-icon-only ${loading ? "btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh">
            <svg class="btn-icon ${loading ? "btn-spin" : ""}" viewBox="0 0 16 16" fill="none"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          lease
            ? `<div class="kv-grid">
                <span class="kv-k">Lease</span><span class="kv-v">${esc(String(lease.leaseId || lease.id || "active"))}</span>
                ${lease.task ? `<span class="kv-k">Task</span><span class="kv-v">${esc(String(lease.task))}</span>` : ""}
                ${Array.isArray(lease.targets) ? `<span class="kv-k">Targets</span><span class="kv-v">${esc(lease.targets.join(", "))}</span>` : ""}
                ${Array.isArray(lease.tiers) ? `<span class="kv-k">Tiers</span><span class="kv-v">${esc(lease.tiers.join(", "))}</span>` : ""}
              </div>`
            : status
              ? `<div class="info-strip"><span>${available ? "Scout Computer reachable · no active drive lease" : "Scout Computer unavailable on this host"}</span></div>`
              : ""
        }

        ${
          preview?.dataUri
            ? `<div class="viewport-frame" id="viewport-frame" title="Click anywhere to place a target coordinate pin">
                <img class="viewport-img" id="viewport-img" src="${preview.dataUri}" alt="${esc(preview.name || "Capture")}" />
                ${pin ? `<span class="viewport-pin" style="left:${pin.pctX}%;top:${pin.pctY}%;"></span>` : ""}
              </div>
              <div class="info-strip">
                <span class="muted-dim">${
                  pin
                    ? `Target pin: (${pin.pxX}, ${pin.pxY}) · ${pin.pctX.toFixed(1)}%, ${pin.pctY.toFixed(1)}%`
                    : "Click anywhere on the capture to pin exact coordinates."
                }</span>
                <div class="inline-actions">
                  ${pin && canContext ? `<button class="btn" id="btn-attach-pin" type="button">Attach Point</button>` : ""}
                  ${pin && canMessage ? `<button class="btn" id="btn-click-pin" type="button">Click Here</button>` : ""}
                </div>
              </div>`
            : ""
        }

        ${renderStageMap(displays, windows)}
      </div>
    </div>
  `;

  document.getElementById("btn-refresh")?.addEventListener("click", () => void refresh());
  document.getElementById("btn-pip")?.addEventListener("click", () => void runControl("pip"));
  document.getElementById("btn-release")?.addEventListener("click", () => void runControl("release"));
  document.getElementById("btn-undo")?.addEventListener("click", () => void runControl("undo_wm"));

  const img = document.getElementById("viewport-img") as HTMLImageElement | null;
  img?.addEventListener("click", (e) => {
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const natW = img.naturalWidth || rect.width;
    const natH = img.naturalHeight || rect.height;
    pin = {
      pctX: relX * 100,
      pctY: relY * 100,
      pxX: Math.round(relX * natW),
      pxY: Math.round(relY * natH),
    };
    render();
  });

  document.getElementById("btn-attach-pin")?.addEventListener("click", () => {
    if (!pin) return;
    const targetDesc = bundleLabel ? ` in ${bundleLabel}` : "";
    void app.updateModelContext({
      content: [{ type: "text", text: `Target point${targetDesc}: x=${pin.pxX}, y=${pin.pxY} (${pin.pctX.toFixed(1)}%, ${pin.pctY.toFixed(1)}%)` }],
    }).catch(() => {});
    notice = `Attached point (${pin.pxX}, ${pin.pxY}) to chat.`;
    render();
  });

  document.getElementById("btn-click-pin")?.addEventListener("click", () => {
    if (!pin) return;
    const targetDesc = bundleLabel ? ` in ${bundleLabel}` : "";
    void app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `Click the pinned target at (${pin.pxX}, ${pin.pxY})${targetDesc}.` }],
    }).catch(() => {});
  });

  root.querySelectorAll<HTMLElement>("[data-attach-win]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const desc = btn.dataset.attachWin ?? "";
      void app.updateModelContext({ content: [{ type: "text", text: `Window: ${desc}` }] }).catch(() => {});
      notice = `Attached ${desc}.`;
      render();
    });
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
  data = sc;
  pin = null;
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

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { dot, esc, refreshButton } from "./ui-kit";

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
  /** Pixel size of the captured image when `dataUri` holds a downscaled copy. */
  sourceWidth?: number;
  sourceHeight?: number;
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
      // Keep the capture already shown when the refresh brings no image for it.
      const shown = data.preview as PreviewData | undefined;
      data = { ...data, ...sc };
      if (shown?.dataUri && !(sc.preview as PreviewData | undefined)?.dataUri) data.preview = shown;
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
  const scale = Math.min((svgW - 24) / totalW, (svgH - 24) / totalH);
  const offX = (svgW - totalW * scale) / 2;
  const offY = (svgH - totalH * scale) / 2;
  const tx = (x: number) => offX + (x - minX) * scale;
  const ty = (y: number) => offY + (y - minY) * scale;

  return `
    <div class="section">
      <div class="sec-bar">
        <span class="sec-head">Window Stage</span>
        <span class="muted-dim">${windows.length} windows${displays.length ? ` · ${displays.length} display${displays.length === 1 ? "" : "s"}` : ""}</span>
      </div>
      <div class="stage-canvas">
        <svg viewBox="0 0 ${svgW} ${svgH}" width="100%" height="${svgH}" preserveAspectRatio="xMidYMid meet">
          ${displays
            .map((d, i) => {
              const b = d.bounds ?? { x: 0, y: 0, width: d.width ?? 1440, height: d.height ?? 900 };
              const x = tx(b.x);
              const y = ty(b.y);
              const w = Math.max(4, b.width * scale);
              const h = Math.max(4, b.height * scale);
              return `<rect class="stage-display-bezel" x="${x - 3}" y="${y - 3}" width="${w + 6}" height="${h + 6}" rx="6" /><rect class="stage-display-screen" x="${x}" y="${y}" width="${w}" height="${h}" rx="3" /><text x="${x + w - 6}" y="${y + h - 6}" text-anchor="end" fill="var(--s-ink-3)" font-size="9" font-family="var(--s-mono)">${esc(d.name || `Display ${d.index ?? i}`)}${b.width ? ` · ${b.width}×${b.height}` : ""}</text>`;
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
              const name = w.app || w.bundleId || `#${w.windowId}`;
              const maxChars = Math.max(0, Math.floor((rw - 10) / 5.6));
              const label = name.length > maxChars ? `${name.slice(0, Math.max(0, maxChars - 1))}…` : name;
              return `
                <g class="stage-win ${isFront ? "stage-win-front" : ""}" tabindex="0" role="button" data-attach-win="${esc(`${name} (windowId=${w.windowId}, bundleId=${w.bundleId})`)}" aria-label="${esc(name)}">
                  <title>${esc(name)}${b.width ? ` · ${b.width}×${b.height} @ ${b.x},${b.y}` : ""}</title>
                  <rect class="stage-win-frame" x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="3" fill="var(--s-surface)" fill-opacity="0.9" stroke="var(--s-line-strong)" stroke-width="${isFront ? 1.4 : 1}" />
                  ${rh > 14 ? `<rect x="${rx}" y="${ry}" width="${rw}" height="${Math.min(11, rh)}" rx="3" fill="var(--s-hover)" />` : ""}
                  ${maxChars > 2 && rh > 14 ? `<text x="${rx + 5}" y="${ry + 8.5}" fill="${isFront ? "var(--s-ink-1)" : "var(--s-ink-2)"}" font-size="8.5" font-weight="${isFront ? 600 : 450}" font-family="var(--s-sans)">${esc(label)}</text>` : ""}
                </g>
              `;
            })
            .join("")}
        </svg>
      </div>
      <div class="files" style="margin-top: 8px;">
        ${windows
          .slice(0, 10)
          .map((w) => `<button class="pill" data-attach-win="${esc(`${w.app || w.bundleId} (windowId=${w.windowId}, bundleId=${w.bundleId})`)}" type="button">${esc(w.app || w.bundleId || `#${w.windowId}`)}</button>`)
          .join("")}
      </div>
    </div>
  `;
}

function hudHtml(p: PinTarget, live: boolean): string {
  const flip = `${p.pctX > 72 ? " viewport-hud-flip-x" : ""}${p.pctY > 80 ? " viewport-hud-flip-y" : ""}`;
  return `<span class="viewport-hud${live ? " viewport-hud-live" : ""}${flip}" style="left:${p.pctX}%;top:${p.pctY}%;">x ${p.pxX} · y ${p.pxY}</span>`;
}

let escBound = false;
function bindEscape() {
  if (escBound) return;
  escBound = true;
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && pin) {
      pin = null;
      render();
    }
  });
}

function render() {
  bindEscape();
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
          ${dot(lease ? "run" : available ? "ok" : "err", Boolean(lease))}
          <span class="title">Scout Computer</span>
          ${bundleLabel ? `<span class="meta-tag">${esc(bundleLabel)}</span>` : ""}
        </div>
        <div class="head-right">
          ${lease ? `<button class="btn btn-ghost" id="btn-pip" type="button">PiP</button><button class="btn btn-ghost" id="btn-release" type="button">Release</button>` : ""}
          ${windows.length ? `<button class="btn btn-ghost" id="btn-undo" type="button">Undo WM</button>` : ""}
          ${refreshButton(loading)}
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          lease
            ? `<div class="lease-strip lease-strip-active" role="status">
                ${dot("run", true)}
                <span class="lease-label">Driving</span>
                <span class="lease-sep"></span>
                <span class="lease-task" title="${esc(String(lease.task || ""))}">${esc(String(lease.task || "Active drive lease"))}</span>
                ${Array.isArray(lease.targets) && lease.targets.length ? `<span class="meta-tag">${esc(lease.targets.join(", "))}</span>` : ""}
                ${Array.isArray(lease.tiers) && lease.tiers.length ? `<span class="meta-tag">${esc(lease.tiers.join("/"))}</span>` : ""}
                <span class="meta-tag" title="Lease id">${esc(String(lease.leaseId || lease.id || "active").slice(0, 12))}</span>
              </div>`
            : status
              ? `<div class="lease-strip" role="status">
                  ${dot(available ? "ok" : "err")}
                  <span class="lease-label">${available ? "Idle" : "Unavailable"}</span>
                  <span class="lease-sep"></span>
                  <span class="lease-task">${available ? "Scout Computer reachable · no active drive lease" : "Scout Computer unavailable on this host"}</span>
                </div>`
              : ""
        }

        ${
          preview?.dataUri
            ? `<div class="viewport-frame ${pin ? "has-pin" : ""}" id="viewport-frame">
                <img class="viewport-img" id="viewport-img" src="${preview.dataUri}" alt="${esc(preview.name || "Capture")}" draggable="false" />
                <span class="viewport-guide viewport-guide-x" id="vp-guide-x" style="left:${pin ? pin.pctX : 50}%;"></span>
                <span class="viewport-guide viewport-guide-y" id="vp-guide-y" style="top:${pin ? pin.pctY : 50}%;"></span>
                ${pin ? `<span class="viewport-pin" style="left:${pin.pctX}%;top:${pin.pctY}%;"></span>${hudHtml(pin, false)}` : ""}
                <span class="viewport-hud viewport-hud-live" id="vp-hud-live" hidden></span>
              </div>
              <div class="info-strip">
                <span class="muted-dim">${
                  pin
                    ? `Pinned (${pin.pxX}, ${pin.pxY}) · ${pin.pctX.toFixed(1)}%, ${pin.pctY.toFixed(1)}% · Esc clears`
                    : "Click the capture to pin a target coordinate."
                }</span>
                <div class="inline-actions">
                  ${pin && canContext ? `<button class="btn" id="btn-attach-pin" type="button">Attach point</button>` : ""}
                  ${pin && canMessage ? `<button class="btn btn-follow-active" id="btn-click-pin" type="button">Click here</button>` : ""}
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
  const liveHud = document.getElementById("vp-hud-live");
  const gx = document.getElementById("vp-guide-x");
  const gy = document.getElementById("vp-guide-y");
  img?.addEventListener("mousemove", (e) => {
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const natW = preview?.sourceWidth || img.naturalWidth || rect.width;
    const natH = preview?.sourceHeight || img.naturalHeight || rect.height;
    if (!pin) {
      if (gx) gx.style.left = `${relX * 100}%`;
      if (gy) gy.style.top = `${relY * 100}%`;
    }
    if (liveHud) {
      liveHud.hidden = false;
      liveHud.textContent = `${Math.round(relX * natW)}, ${Math.round(relY * natH)}`;
      liveHud.style.left = `${relX * 100}%`;
      liveHud.style.top = `${relY * 100}%`;
      liveHud.classList.toggle("viewport-hud-flip-x", relX > 0.72);
      liveHud.classList.toggle("viewport-hud-flip-y", relY > 0.8);
    }
  });
  img?.addEventListener("mouseleave", () => {
    if (liveHud) liveHud.hidden = true;
  });
  img?.addEventListener("click", (e) => {
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const natW = preview?.sourceWidth || img.naturalWidth || rect.width;
    const natH = preview?.sourceHeight || img.naturalHeight || rect.height;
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

  root.querySelectorAll<Element>("[data-attach-win]").forEach((btn) => {
    const attach = () => {
      const desc = btn.getAttribute("data-attach-win") ?? "";
      void app.updateModelContext({ content: [{ type: "text", text: `Window: ${desc}` }] }).catch(() => {});
      notice = `Attached ${desc}.`;
      render();
    };
    btn.addEventListener("click", attach);
    btn.addEventListener("keydown", (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === "Enter" || k === " ") {
        e.preventDefault();
        attach();
      }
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

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";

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

type BeforeAfterPair = {
  stem: string;
  before: string;
  after: string;
};

type ShowPayload = {
  id?: string;
  url?: string;
  title?: string;
  caption?: string;
  paths?: string[];
  questions?: string[];
  audience?: string;
  createdAt?: number;
  initialPreview?: PreviewPayload;
  beforeAfterPairs?: BeforeAfterPair[];
};

type ArcNode = {
  id: string;
  label: string;
  subtitle?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  badge?: string;
  sourcePath?: string;
};

type ArcEdge = {
  from: string;
  to: string;
  label?: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();
const app = new App({ name: "Scout Show Preview", version: "0.4.0" }, {});

let showData: ShowPayload = {};
let feedback = "";
let selectedPath: string | null = null;
let preview: PreviewPayload | null = null;
let loadingPreview = false;
let notice: string | null = null;

// Atlas diagram state
let arcViewMode: "diagram" | "source" = "diagram";
let selectedArcNodeId: string | null = null;
let arcZoom = 1;
let arcPan = { x: 0, y: 0 };
let arcEdgeStyle: "curved" | "orthogonal" = "curved";

// Before/after comparison state
let comparePair: BeforeAfterPair | null = null;
let compareBeforeUri: string | null = null;
let compareAfterUri: string | null = null;
let compareLoading = false;
let compareSplit = 50;

function escapeHtml(text: string): string {
  return String(text ?? "")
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

function iconExternal(): string {
  return `<svg class="btn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 3h3.5v3.5M13 3l-5.75 5.75M6.75 4H4.5A1.5 1.5 0 0 0 3 5.5v6A1.5 1.5 0 0 0 4.5 13h6a1.5 1.5 0 0 0 1.5-1.5V9.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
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

function parseArcDiagram(raw: string): { nodes: ArcNode[]; edges: ArcEdge[]; title?: string } | null {
  try {
    const doc = JSON.parse(raw) as Record<string, any>;
    if (!doc || typeof doc !== "object") return null;
    const nodeData = (doc.nodeData && typeof doc.nodeData === "object" ? doc.nodeData : {}) as Record<string, any>;
    const rawNodes: Record<string, any> =
      doc.nodes && typeof doc.nodes === "object" && !Array.isArray(doc.nodes)
        ? doc.nodes
        : Array.isArray(doc.nodes)
          ? Object.fromEntries(doc.nodes.map((n: any, i: number) => [String(n.id ?? `n${i}`), n]))
          : {};
    const ids = Object.keys(rawNodes);
    if (ids.length === 0) return null;

    const nodes: ArcNode[] = ids.map((id, idx) => {
      const n = rawNodes[id] ?? {};
      const nd = nodeData[id] ?? {};
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      const x = typeof n.x === "number" ? n.x : col * 210 + 24;
      const y = typeof n.y === "number" ? n.y : row * 104 + 24;
      const w = typeof n.width === "number" ? n.width : typeof n.w === "number" ? n.w : 176;
      const h = typeof n.height === "number" ? n.height : typeof n.h === "number" ? n.h : 64;
      const label = String(nd.name || nd.title || n.label || n.name || id);
      const subtitle = nd.subtitle || nd.kind || n.subtitle || n.sublabel || undefined;
      const badge = nd.diff?.status || nd.badge || n.badge || undefined;
      const sourcePath = nd.source?.path || n.source?.path || undefined;
      return { id, label, subtitle: subtitle ? String(subtitle) : undefined, x, y, w, h, badge: badge ? String(badge) : undefined, sourcePath: sourcePath ? String(sourcePath) : undefined };
    });

    const rawEdges = Array.isArray(doc.connectors) ? doc.connectors : Array.isArray(doc.edges) ? doc.edges : [];
    const edges: ArcEdge[] = rawEdges
      .map((e: any) => ({
        from: String(e.from ?? e.source ?? ""),
        to: String(e.to ?? e.target ?? ""),
        label: typeof e.label === "string" ? e.label : undefined,
      }))
      .filter((e: ArcEdge) => e.from && e.to);

    return { nodes, edges, title: typeof doc.title === "string" ? doc.title : undefined };
  } catch {
    return null;
  }
}

type Side = "l" | "r" | "t" | "b";

function anchor(n: ArcNode, side: Side): { x: number; y: number } {
  if (side === "l") return { x: n.x, y: n.y + n.h / 2 };
  if (side === "r") return { x: n.x + n.w, y: n.y + n.h / 2 };
  if (side === "t") return { x: n.x + n.w / 2, y: n.y };
  return { x: n.x + n.w / 2, y: n.y + n.h };
}

/** Connect facing sides: horizontal when nodes sit side by side, vertical when stacked. */
function edgePath(a: ArcNode, b: ArcNode, style: "curved" | "orthogonal"): { d: string; mx: number; my: number } {
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  const horizontal = Math.abs(dx) * 0.8 >= Math.abs(dy);
  const p1 = anchor(a, horizontal ? (dx >= 0 ? "r" : "l") : dy >= 0 ? "b" : "t");
  const p2 = anchor(b, horizontal ? (dx >= 0 ? "l" : "r") : dy >= 0 ? "t" : "b");
  const mx = (p1.x + p2.x) / 2;
  const my = (p1.y + p2.y) / 2;
  if (style === "orthogonal") {
    const r = 6;
    if (horizontal) {
      const sy = Math.sign(p2.y - p1.y);
      const sx = Math.sign(p2.x - p1.x) || 1;
      if (!sy || Math.abs(p2.y - p1.y) < r * 2) return { d: `M${p1.x},${p1.y} H${p2.x}`, mx, my };
      return {
        d: `M${p1.x},${p1.y} H${mx - sx * r} Q${mx},${p1.y} ${mx},${p1.y + sy * r} V${p2.y - sy * r} Q${mx},${p2.y} ${mx + sx * r},${p2.y} H${p2.x}`,
        mx,
        my,
      };
    }
    const sx = Math.sign(p2.x - p1.x);
    const sy = Math.sign(p2.y - p1.y) || 1;
    if (!sx || Math.abs(p2.x - p1.x) < r * 2) return { d: `M${p1.x},${p1.y} V${p2.y}`, mx, my };
    return {
      d: `M${p1.x},${p1.y} V${my - sy * r} Q${p1.x},${my} ${p1.x + sx * r},${my} H${p2.x - sx * r} Q${p2.x},${my} ${p2.x},${my + sy * r} V${p2.y}`,
      mx,
      my,
    };
  }
  const k = horizontal ? Math.max(24, Math.abs(p2.x - p1.x) * 0.5) : Math.max(24, Math.abs(p2.y - p1.y) * 0.5);
  const c1 = horizontal ? { x: p1.x + Math.sign(dx || 1) * k, y: p1.y } : { x: p1.x, y: p1.y + Math.sign(dy || 1) * k };
  const c2 = horizontal ? { x: p2.x - Math.sign(dx || 1) * k, y: p2.y } : { x: p2.x, y: p2.y - Math.sign(dy || 1) * k };
  return { d: `M${p1.x},${p1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p2.x},${p2.y}`, mx, my };
}

function badgeTone(badge: string): string {
  const b = badge.toLowerCase();
  if (/(add|new|creat)/.test(b)) return "ok";
  if (/(remov|delet|drop|fail|err)/.test(b)) return "err";
  if (/(mod|chang|updat|edit|renam)/.test(b)) return "warn";
  return "muted";
}

function clip(text: string, maxPx: number, pxPerChar: number): string {
  const max = Math.max(1, Math.floor(maxPx / pxPerChar));
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}

function renderArcSvg(parsed: { nodes: ArcNode[]; edges: ArcEdge[] }, canContext: boolean): string {
  const byId = new Map(parsed.nodes.map((n) => [n.id, n]));
  const minX = Math.min(...parsed.nodes.map((n) => n.x)) - 24;
  const minY = Math.min(...parsed.nodes.map((n) => n.y)) - 24;
  const maxX = Math.max(...parsed.nodes.map((n) => n.x + n.w)) + 24;
  const maxY = Math.max(...parsed.nodes.map((n) => n.y + n.h)) + 24;
  const fitW = Math.max(240, maxX - minX);
  const fitH = Math.max(140, maxY - minY);
  const vbW = fitW / arcZoom;
  const vbH = fitH / arcZoom;
  const vbX = minX + (fitW - vbW) / 2 + arcPan.x;
  const vbY = minY + (fitH - vbH) / 2 + arcPan.y;
  const selected = selectedArcNodeId ? byId.get(selectedArcNodeId) ?? null : null;
  const linked = new Set<string>();
  if (selected) {
    for (const e of parsed.edges) {
      if (e.from === selected.id) linked.add(e.to);
      if (e.to === selected.id) linked.add(e.from);
    }
  }
  const height = Math.min(360, Math.max(200, Math.round(fitH * 0.65)));
  return `
    <div class="arc-canvas" id="arc-canvas">
      <svg id="arc-svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="100%" height="${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Atlas diagram">
        <defs>
          <marker id="arc-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--s-line-hover)" />
          </marker>
          <marker id="arc-arrow-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--s-accent)" />
          </marker>
        </defs>
        ${parsed.edges
          .map((e) => {
            const a = byId.get(e.from);
            const b = byId.get(e.to);
            if (!a || !b) return "";
            const { d, mx, my } = edgePath(a, b, arcEdgeStyle);
            const hot = Boolean(selected && (e.from === selected.id || e.to === selected.id));
            const lw = e.label ? Math.min(140, e.label.length * 5.8 + 8) : 0;
            return `
              <path class="arc-edge ${hot ? "arc-edge-hot" : ""}" d="${d}" marker-end="url(#${hot ? "arc-arrow-hot" : "arc-arrow"})" />
              ${
                e.label
                  ? `<rect class="arc-edge-label-bg" x="${mx - lw / 2}" y="${my - 7}" width="${lw}" height="13" rx="3" /><text class="arc-edge-label" x="${mx}" y="${my + 3}" text-anchor="middle">${escapeHtml(clip(e.label, 132, 5.8))}</text>`
                  : ""
              }
            `;
          })
          .join("")}
        ${parsed.nodes
          .map((n) => {
            const isSel = selectedArcNodeId === n.id;
            const dim = Boolean(selected && !isSel && !linked.has(n.id));
            const badgeW = n.badge ? Math.min(n.w * 0.45, n.badge.length * 5.4 + 10) : 0;
            const labelRoom = n.w - 20 - (badgeW ? badgeW + 6 : 0);
            return `
              <g class="arc-node ${isSel ? "arc-node-sel" : ""} ${dim ? "arc-node-dim" : ""}" data-arc-node="${escapeHtml(n.id)}" tabindex="0" role="button" aria-pressed="${isSel}" aria-label="${escapeHtml(n.label)}">
                <title>${escapeHtml(n.label)}${n.sourcePath ? ` — ${escapeHtml(n.sourcePath)}` : ""}</title>
                <rect class="arc-node-frame" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="7" />
                <rect class="arc-node-rail" x="${n.x}" y="${n.y + 10}" width="2" height="${Math.max(6, n.h - 20)}" rx="1" />
                <text class="arc-node-label" x="${n.x + 12}" y="${n.y + (n.subtitle ? n.h / 2 - 3 : n.h / 2 + 4)}">${escapeHtml(clip(n.label, labelRoom, 6.6))}</text>
                ${n.subtitle ? `<text class="arc-node-sub" x="${n.x + 12}" y="${n.y + n.h / 2 + 13}">${escapeHtml(clip(n.subtitle, n.w - 22, 5.8))}</text>` : ""}
                ${
                  n.badge
                    ? `<g class="arc-badge-${badgeTone(n.badge)}"><rect class="arc-badge-bg" x="${n.x + n.w - 8 - badgeW}" y="${n.y + 8}" width="${badgeW}" height="14" rx="7" /><text class="arc-badge-text" x="${n.x + n.w - 8 - badgeW / 2}" y="${n.y + 18}" text-anchor="middle">${escapeHtml(clip(n.badge.toUpperCase(), badgeW - 6, 5.4))}</text></g>`
                    : ""
                }
              </g>
            `;
          })
          .join("")}
      </svg>
      <div class="arc-toolbar" role="toolbar" aria-label="Diagram zoom">
        <button type="button" id="arc-zoom-out" aria-label="Zoom out">−</button>
        <span>${Math.round(arcZoom * 100)}%</span>
        <button type="button" id="arc-zoom-in" aria-label="Zoom in">+</button>
        <button type="button" id="arc-fit" aria-label="Fit diagram">Fit</button>
        <button type="button" id="arc-edge-style" aria-label="Toggle connector style" title="Connector style">${arcEdgeStyle === "curved" ? "⌒" : "⌐"}</button>
      </div>
    </div>
    ${
      selected
        ? `<div class="info-strip" style="margin-top:6px;">
            <span class="muted" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong style="color:var(--s-ink-1);font-weight:550;">${escapeHtml(selected.label)}</strong>${selected.sourcePath ? ` · ${escapeHtml(selected.sourcePath)}` : ""}${linked.size ? ` · ${linked.size} linked` : ""}</span>
            <div class="inline-actions">
              ${selected.sourcePath ? `<button class="btn btn-ghost" id="btn-arc-open" type="button">Open source</button>` : ""}
              ${canContext ? `<button class="btn btn-ghost" id="btn-arc-attach" type="button">Attach node</button>` : ""}
            </div>
          </div>`
        : `<div class="muted-dim" style="margin-top:4px;">Select a node to trace its links · drag to pan · pinch or +/− to zoom.</div>`
    }
  `;
}

async function openCompare(pair: BeforeAfterPair) {
  comparePair = pair;
  compareLoading = true;
  compareBeforeUri = null;
  compareAfterUri = null;
  compareSplit = 50;
  arcZoom = 1;
  render();
  try {
    const [bRes, aRes] = await Promise.all([
      app.callServerTool({ name: "scout_artifact_preview", arguments: { path: pair.before } }),
      app.callServerTool({ name: "scout_artifact_preview", arguments: { path: pair.after } }),
    ]);
    compareBeforeUri = ((bRes as any)?.structuredContent as PreviewPayload | undefined)?.dataUri ?? null;
    compareAfterUri = ((aRes as any)?.structuredContent as PreviewPayload | undefined)?.dataUri ?? null;
  } catch {
    notice = "Could not load before/after captures.";
  } finally {
    compareLoading = false;
    render();
  }
}

async function selectFile(filePath: string) {
  comparePair = null;
  selectedPath = filePath;
  selectedArcNodeId = null;
  arcZoom = 1;
  arcPan = { x: 0, y: 0 };
  if (showData.initialPreview?.path === filePath) {
    preview = showData.initialPreview;
    render();
    return;
  }
  loadingPreview = true;
  render();
  try {
    const isArc = filePath.toLowerCase().endsWith(".arc.json");
    const res = await app.callServerTool({
      name: "scout_artifact_preview",
      arguments: { path: filePath, maxBytes: isArc ? 160_000 : 16_000 },
    });
    preview = ((res as any)?.structuredContent ?? null) as PreviewPayload | null;
  } catch {
    preview = null;
  } finally {
    loadingPreview = false;
    render();
  }
}

function setCompareSplit(value: number) {
  compareSplit = Math.max(0, Math.min(100, value));
  const before = document.getElementById("compare-before");
  const div = document.getElementById("compare-divider");
  const slider = document.getElementById("compare-slider") as HTMLInputElement | null;
  const pct = document.getElementById("compare-pct");
  const bl = document.getElementById("compare-badge-l");
  const br = document.getElementById("compare-badge-r");
  if (before) before.style.clipPath = `inset(0 ${100 - compareSplit}% 0 0)`;
  if (div) div.style.left = `${compareSplit}%`;
  if (slider && Number(slider.value) !== compareSplit) slider.value = String(compareSplit);
  if (pct) pct.textContent = `${Math.round(compareSplit)}%`;
  if (bl) bl.style.opacity = compareSplit < 12 ? "0" : "1";
  if (br) br.style.opacity = compareSplit > 88 ? "0" : "1";
}

let arcDragMoved = false;

function setArcZoom(next: number) {
  arcZoom = Math.max(0.4, Math.min(4, Math.round(next * 100) / 100));
  if (arcZoom === 1) arcPan = { x: 0, y: 0 };
  render();
}

function bindArcViewport() {
  const canvas = document.getElementById("arc-canvas");
  const svg = document.getElementById("arc-svg") as SVGSVGElement | null;
  document.getElementById("arc-zoom-in")?.addEventListener("click", () => setArcZoom(arcZoom * 1.25));
  document.getElementById("arc-zoom-out")?.addEventListener("click", () => setArcZoom(arcZoom / 1.25));
  document.getElementById("arc-fit")?.addEventListener("click", () => {
    arcPan = { x: 0, y: 0 };
    setArcZoom(1);
  });
  document.getElementById("arc-edge-style")?.addEventListener("click", () => {
    arcEdgeStyle = arcEdgeStyle === "curved" ? "orthogonal" : "curved";
    render();
  });
  if (!canvas || !svg) return;
  canvas.addEventListener(
    "wheel",
    (e) => {
      // Plain wheel keeps scrolling the host; pinch / ⌘-wheel zooms the diagram.
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setArcZoom(arcZoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    },
    { passive: false },
  );
  let start: { x: number; y: number; px: number; py: number } | null = null;
  let baseX = svg.viewBox.baseVal.x;
  let baseY = svg.viewBox.baseVal.y;
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    arcDragMoved = false;
    baseX = svg.viewBox.baseVal.x;
    baseY = svg.viewBox.baseVal.y;
    start = { x: e.clientX, y: e.clientY, px: arcPan.x, py: arcPan.y };
  });
  svg.addEventListener("pointermove", (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!arcDragMoved && Math.hypot(dx, dy) < 4) return;
    if (!arcDragMoved) {
      arcDragMoved = true;
      svg.setPointerCapture(e.pointerId);
      canvas.classList.add("arc-panning");
    }
    const rect = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    // preserveAspectRatio=meet: one screen px maps to the larger of the two axis ratios.
    const k = Math.max(vb.width / rect.width, vb.height / rect.height);
    arcPan = { x: start.px - dx * k, y: start.py - dy * k };
    svg.setAttribute("viewBox", `${baseX + (arcPan.x - start.px)} ${baseY + (arcPan.y - start.py)} ${vb.width} ${vb.height}`);
  });
  const end = (e: PointerEvent) => {
    if (svg.hasPointerCapture(e.pointerId)) svg.releasePointerCapture(e.pointerId);
    canvas.classList.remove("arc-panning");
    start = null;
    // Let the click that follows a drag be ignored, then reset.
    window.setTimeout(() => {
      arcDragMoved = false;
    }, 0);
  };
  svg.addEventListener("pointerup", end);
  svg.addEventListener("pointercancel", end);
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const paths = showData.paths ?? [];
  const pairs = showData.beforeAfterPairs ?? [];
  const questions = showData.questions ?? [];
  const rawTitle = (showData.title ?? "").trim();
  const displayTitle =
    rawTitle && !UUID_RE.test(rawTitle)
      ? rawTitle
      : (showData.caption ?? "").split("\n")[0]?.trim() || rawTitle || showData.id || "Scout Show";

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canOpenLinks = Boolean(caps?.openLinks && showData.url);
  const canMessage = Boolean(caps?.message);
  const canContext = Boolean(caps?.updateModelContext);

  const isArcFile = Boolean(preview?.ok && preview.kind === "text" && preview.name.toLowerCase().endsWith(".arc.json") && typeof preview.content === "string");
  const parsedArc = isArcFile && preview?.content ? parseArcDiagram(preview.content) : null;

  root.innerHTML = `
    <div class="card">
      <div class="head">
        <div class="head-left">
          <span class="title">${escapeHtml(displayTitle)}</span>
          ${showData.audience ? `<span class="meta-tag">${escapeHtml(showData.audience)}</span>` : ""}
        </div>
        <div class="head-right">
          ${parsedArc ? `<div class="seg"><button class="seg-btn ${arcViewMode === "diagram" ? "seg-active" : ""}" id="btn-arc-diagram" type="button">Diagram</button><button class="seg-btn ${arcViewMode === "source" ? "seg-active" : ""}" id="btn-arc-source" type="button">JSON</button></div>` : ""}
          ${selectedPath ? `<button class="btn btn-ghost" id="btn-tab" type="button">Open in tab</button>` : ""}
          ${canOpenLinks ? `<button class="btn btn-ghost btn-icon-only" id="btn-url" type="button" title="Open ${escapeHtml(showData.url ?? "")}" aria-label="Open in Scout">${iconExternal()}</button>` : ""}
        </div>
      </div>

      ${showData.caption && showData.caption.trim() !== displayTitle ? `<div class="inspector-copy">${escapeHtml(showData.caption)}</div>` : ""}
      ${notice ? `<div class="info-strip"><span>${escapeHtml(notice)}</span></div>` : ""}

      ${
        paths.length > 0 || pairs.length > 0
          ? `<div class="flight-meta-row">
              <div class="files">
                ${pairs
                  .map(
                    (pair, idx) =>
                      `<button class="pill ${comparePair?.stem === pair.stem ? "pill-active" : ""}" data-compare-idx="${idx}" type="button">Compare: ${escapeHtml(pair.stem)}</button>`,
                  )
                  .join("")}
                ${paths
                  .map(
                    (p, idx) =>
                      `<button class="pill ${!comparePair && selectedPath === p ? "pill-active" : ""}" data-path-idx="${idx}" type="button" title="${escapeHtml(p)}">${escapeHtml(basename(p))}</button>`,
                  )
                  .join("")}
              </div>
              ${
                preview && !loadingPreview && !comparePair
                  ? `<div class="inline-actions">
                      <span class="muted-dim" title="${escapeHtml(preview.mime)}">${escapeHtml(formatBytes(preview.size))}${preview.truncated ? ` · first ${preview.lineCount ?? 0} lines` : ""}</span>
                      ${canContext ? `<button class="btn btn-ghost" id="btn-attach" type="button">Attach</button>` : ""}
                    </div>`
                  : ""
              }
            </div>`
          : ""
      }

      ${
        comparePair
          ? compareLoading
            ? `<div class="preview-box"><div class="empty">Loading before/after captures…</div></div>`
            : compareBeforeUri && compareAfterUri
              ? `<div class="compare-box">
                  <div class="compare-stage" id="compare-stage">
                    <img class="compare-img" src="${compareAfterUri}" alt="After" />
                    <div class="compare-before" id="compare-before" style="clip-path: inset(0 ${100 - compareSplit}% 0 0);">
                      <img class="compare-img" src="${compareBeforeUri}" alt="Before" />
                    </div>
                    <div class="compare-divider" id="compare-divider" style="left:${compareSplit}%;">
                      <span class="compare-grip" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><path d="M6 4.5L2.5 8 6 11.5M10 4.5l3.5 3.5-3.5 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
                    </div>
                    <span class="compare-badge compare-badge-l" id="compare-badge-l" style="opacity:${compareSplit < 12 ? 0 : 1};">Before</span>
                    <span class="compare-badge compare-badge-r" id="compare-badge-r" style="opacity:${compareSplit > 88 ? 0 : 1};">After</span>
                  </div>
                  <div class="compare-foot">
                    <input class="compare-slider" id="compare-slider" type="range" min="0" max="100" step="0.5" value="${compareSplit}" aria-label="Before and after comparison split" />
                    <span class="compare-pct" id="compare-pct">${Math.round(compareSplit)}%</span>
                  </div>
                </div>`
              : `<div class="empty">Unable to display comparison images (files may exceed inline image limit).</div>`
          : loadingPreview
            ? `<div class="preview-box"><div class="empty">Loading preview…</div></div>`
            : preview
              ? `<div class="preview-box">
                  ${
                    !preview.ok
                      ? `<div class="err-quote">${escapeHtml(preview.error ?? "Unable to preview.")}</div>`
                      : parsedArc && arcViewMode === "diagram"
                        ? renderArcSvg(parsedArc, canContext)
                        : preview.kind === "image" && preview.dataUri
                          ? `<img class="preview-img" src="${preview.dataUri}" alt="${escapeHtml(preview.name)}" />`
                          : preview.kind === "text" && typeof preview.content === "string"
                            ? `<pre class="preview-code">${escapeHtml(preview.content)}</pre>`
                            : `<div class="empty">Binary file · ${escapeHtml(preview.mime)}</div>`
                  }
                </div>`
              : ""
      }

      ${
        questions.length > 0
          ? `<div class="section">
              <div class="sec-bar"><span class="sec-head">Review questions</span></div>
              <div class="questions">
                ${questions
                  .map(
                    (q, idx) =>
                      `<div class="q-row">
                        <span class="q-text">${escapeHtml(q)}</span>
                        ${canMessage && showData.audience !== "Canvas" ? `<button class="btn" data-q-idx="${idx}" type="button">Answer</button>` : ""}
                      </div>`,
                  )
                  .join("")}
              </div>
              ${showData.audience === "Canvas" && canMessage ? `<form class="flight-dock" id="feedback">
                <input class="flight-dock-input" aria-label="Review feedback" maxlength="2000" required placeholder="Add feedback…" value="${escapeHtml(feedback)}" />
                <button class="flight-dock-btn" type="submit">Send to chat</button>
              </form>` : ""}
            </div>`
          : ""
      }
    </div>
  `;
  const form = document.querySelector<HTMLFormElement>("#feedback");
  form?.addEventListener("input", () => { feedback = form.querySelector("input")!.value; });
  form?.addEventListener("submit", async event => {
    event.preventDefault();
    if (!feedback.trim()) return;
    form.querySelector("button")!.disabled = true;
    try {
      const result = await app.sendMessage({ role: "user", content: [{ type: "text", text: `Feedback on ${displayTitle}: ${feedback.trim()}` }] });
      if (result.isError) throw new Error();
      feedback = "";
      notice = "Feedback sent to chat.";
    } catch {
      notice = "Could not send. Copy your feedback into chat.";
    }
    render();
  });

  document.getElementById("btn-url")?.addEventListener("click", () => {
    if (showData.url) void app.openLink({ url: showData.url });
  });
  document.getElementById("btn-tab")?.addEventListener("click", () => {
    if (selectedPath) openFileInTab(selectedPath);
  });
  document.getElementById("btn-attach")?.addEventListener("click", () => {
    if (!selectedPath) return;
    void app.updateModelContext({
      content: [{ type: "text", text: `Scout Show (${showData.title ?? showData.id ?? "artifact"}): ${selectedPath}` }],
    });
    notice = "Attached file reference to your next message.";
    render();
  });

  document.getElementById("btn-arc-diagram")?.addEventListener("click", () => {
    arcViewMode = "diagram";
    render();
  });
  document.getElementById("btn-arc-source")?.addEventListener("click", () => {
    arcViewMode = "source";
    render();
  });

  for (const el of Array.from(document.querySelectorAll<SVGGElement>("[data-arc-node]"))) {
    const pick = () => {
      const id = el.getAttribute("data-arc-node");
      selectedArcNodeId = selectedArcNodeId === id ? null : id;
      render();
      if (id) document.querySelector<SVGGElement>(`[data-arc-node="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
    };
    el.addEventListener("click", (e) => {
      if (arcDragMoved) return;
      e.stopPropagation();
      pick();
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pick();
      }
    });
  }
  bindArcViewport();
  document.getElementById("btn-arc-open")?.addEventListener("click", () => {
    const node = parsedArc?.nodes.find((n) => n.id === selectedArcNodeId);
    if (node?.sourcePath) openFileInTab(node.sourcePath);
  });
  document.getElementById("btn-arc-attach")?.addEventListener("click", () => {
    const node = parsedArc?.nodes.find((n) => n.id === selectedArcNodeId);
    if (!node) return;
    void app.updateModelContext({
      content: [{ type: "text", text: `Atlas node "${node.label}" (${node.id})${node.sourcePath ? ` — source: ${node.sourcePath}` : ""}` }],
    });
    notice = `Attached node "${node.label}" to chat.`;
    render();
  });

  const slider = document.getElementById("compare-slider") as HTMLInputElement | null;
  slider?.addEventListener("input", () => setCompareSplit(Number(slider.value)));
  const stage = document.getElementById("compare-stage");
  if (stage) {
    const fromEvent = (e: PointerEvent) => {
      const rect = stage.getBoundingClientRect();
      if (rect.width) setCompareSplit(((e.clientX - rect.left) / rect.width) * 100);
    };
    stage.addEventListener("pointerdown", (e) => {
      stage.setPointerCapture(e.pointerId);
      stage.classList.add("compare-dragging");
      fromEvent(e);
    });
    stage.addEventListener("pointermove", (e) => {
      if (stage.hasPointerCapture(e.pointerId)) fromEvent(e);
    });
    const end = (e: PointerEvent) => {
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      stage.classList.remove("compare-dragging");
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-compare-idx]"))) {
    btn.addEventListener("click", () => {
      const pair = pairs[Number(btn.dataset.compareIdx)];
      if (pair) void openCompare(pair);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-path-idx]"))) {
    btn.addEventListener("click", () => {
      const p = paths[Number(btn.dataset.pathIdx)];
      if (p) void selectFile(p);
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-q-idx]"))) {
    btn.addEventListener("click", () => {
      const q = questions[Number(btn.dataset.qIdx)];
      if (!q) return;
      void app
        .sendMessage({
          role: "user",
          content: [{ type: "text", text: `Re: "${showData.title ?? showData.id ?? "Scout Show"}" — answering "${q}": ` }],
        })
        .catch(() => {});
    });
  }
}

app.ontoolinput = ({ arguments: args }) => {
  const a = (args ?? {}) as Record<string, any>;
  const paths = Array.isArray(a.paths) ? a.paths : typeof a.path === "string" ? [a.path] : [];
  showData = {
    title: typeof a.title === "string" ? a.title : undefined,
    caption: typeof a.caption === "string" ? a.caption : undefined,
    paths,
    questions: Array.isArray(a.questions) ? a.questions : [],
    audience: typeof a.audience === "string" ? a.audience : undefined,
  };
  feedback = "";
  preview = null;
  notice = null;
  selectedPath = paths[0] ?? null;
  render();
};

app.ontoolresult = (result) => {
  const sc = ((result as any)?.structuredContent ?? {}) as ShowPayload;
  showData = { ...showData, ...sc };
  const first = showData.paths?.[0] ?? null;
  selectedPath = sc.audience === "Canvas" ? null : selectedPath ?? first;
  if (result.isError) notice = "Could not preview this artifact. Try inline content or a workspace file.";
  if (sc.initialPreview) {
    preview = sc.initialPreview;
  }
  if (sc.beforeAfterPairs && sc.beforeAfterPairs.length > 0 && !comparePair) {
    void openCompare(sc.beforeAfterPairs[0]!);
    return;
  }
  render();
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

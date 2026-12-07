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
let selectedPath: string | null = null;
let preview: PreviewPayload | null = null;
let loadingPreview = false;
let notice: string | null = null;

// Atlas diagram state
let arcViewMode: "diagram" | "source" = "diagram";
let selectedArcNodeId: string | null = null;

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

function renderArcSvg(parsed: { nodes: ArcNode[]; edges: ArcEdge[] }, canContext: boolean): string {
  const byId = new Map(parsed.nodes.map((n) => [n.id, n]));
  const minX = Math.min(...parsed.nodes.map((n) => n.x)) - 20;
  const minY = Math.min(...parsed.nodes.map((n) => n.y)) - 20;
  const maxX = Math.max(...parsed.nodes.map((n) => n.x + n.w)) + 20;
  const maxY = Math.max(...parsed.nodes.map((n) => n.y + n.h)) + 20;
  const vbW = Math.max(240, maxX - minX);
  const vbH = Math.max(140, maxY - minY);
  const selected = selectedArcNodeId ? byId.get(selectedArcNodeId) ?? null : null;

  return `
    <div class="arc-canvas">
      <svg viewBox="${minX} ${minY} ${vbW} ${vbH}" width="100%" height="${Math.min(340, Math.max(180, Math.round(vbH * 0.65)))}" preserveAspectRatio="xMidYMid meet">
        <defs>
          <marker id="arc-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--s-ink-3)" />
          </marker>
        </defs>
        ${parsed.edges
          .map((e) => {
            const a = byId.get(e.from);
            const b = byId.get(e.to);
            if (!a || !b) return "";
            const x1 = a.x + a.w / 2;
            const y1 = a.y + a.h / 2;
            const x2 = b.x + b.w / 2;
            const y2 = b.y + b.h / 2;
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            return `
              <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--s-line-strong)" stroke-width="1.35" marker-end="url(#arc-arrow)" />
              ${e.label ? `<text x="${mx}" y="${my - 4}" text-anchor="middle" fill="var(--s-ink-3)" font-size="10" font-family="var(--s-mono)">${escapeHtml(e.label)}</text>` : ""}
            `;
          })
          .join("")}
        ${parsed.nodes
          .map((n) => {
            const isSel = selectedArcNodeId === n.id;
            return `
              <g class="arc-node" data-arc-node="${escapeHtml(n.id)}" style="cursor:pointer;">
                <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="6" fill="var(--s-surface)" stroke="${isSel ? "var(--s-accent)" : "var(--s-line-strong)"}" stroke-width="${isSel ? 1.8 : 1.1}" />
                <text x="${n.x + 10}" y="${n.y + 24}" fill="var(--s-ink-1)" font-size="12" font-weight="550" font-family="var(--s-sans)">${escapeHtml(n.label.slice(0, 24))}</text>
                ${n.subtitle ? `<text x="${n.x + 10}" y="${n.y + 42}" fill="var(--s-ink-3)" font-size="10" font-family="var(--s-mono)">${escapeHtml(n.subtitle.slice(0, 26))}</text>` : ""}
                ${n.badge ? `<text x="${n.x + n.w - 8}" y="${n.y + 16}" text-anchor="end" fill="var(--s-accent)" font-size="9.5" font-family="var(--s-mono)">${escapeHtml(n.badge)}</text>` : ""}
              </g>
            `;
          })
          .join("")}
      </svg>
    </div>
    ${
      selected
        ? `<div class="info-strip" style="margin-top:6px;">
            <span class="muted"><strong>${escapeHtml(selected.label)}</strong>${selected.sourcePath ? ` · ${escapeHtml(selected.sourcePath)}` : ""}</span>
            <div class="inline-actions">
              ${selected.sourcePath ? `<button class="btn btn-ghost" id="btn-arc-open" type="button">Open Source</button>` : ""}
              ${canContext ? `<button class="btn btn-ghost" id="btn-arc-attach" type="button">Attach Node</button>` : ""}
            </div>
          </div>`
        : `<div class="muted-dim" style="margin-top:4px;">Click any diagram node to inspect or open its source file.</div>`
    }
  `;
}

async function openCompare(pair: BeforeAfterPair) {
  comparePair = pair;
  compareLoading = true;
  compareBeforeUri = null;
  compareAfterUri = null;
  compareSplit = 50;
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
          ${parsedArc ? `<button class="pill ${arcViewMode === "diagram" ? "pill-active" : ""}" id="btn-arc-diagram" type="button">Diagram</button><button class="pill ${arcViewMode === "source" ? "pill-active" : ""}" id="btn-arc-source" type="button">JSON</button>` : ""}
          ${selectedPath ? `<button class="btn btn-ghost" id="btn-tab" type="button">Open in Tab</button>` : ""}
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
                  <div class="compare-stage">
                    <img class="compare-img" src="${compareAfterUri}" alt="After" />
                    <div class="compare-before" id="compare-before" style="clip-path: inset(0 ${100 - compareSplit}% 0 0);">
                      <img class="compare-img" src="${compareBeforeUri}" alt="Before" />
                    </div>
                    <div class="compare-divider" id="compare-divider" style="left:${compareSplit}%;"></div>
                    <span class="compare-badge compare-badge-l">Before</span>
                    <span class="compare-badge compare-badge-r">After</span>
                  </div>
                  <input class="compare-slider" id="compare-slider" type="range" min="0" max="100" value="${compareSplit}" aria-label="Before and after comparison split" />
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
                        ${canMessage ? `<button class="btn" data-q-idx="${idx}" type="button">Answer</button>` : ""}
                      </div>`,
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }
    </div>
  `;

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

  for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-arc-node]"))) {
    el.addEventListener("click", () => {
      selectedArcNodeId = el.dataset.arcNode ?? null;
      render();
    });
  }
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
  slider?.addEventListener("input", () => {
    compareSplit = Number(slider.value);
    const before = document.getElementById("compare-before");
    const div = document.getElementById("compare-divider");
    if (before) before.style.clipPath = `inset(0 ${100 - compareSplit}% 0 0)`;
    if (div) div.style.left = `${compareSplit}%`;
  });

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
  selectedPath = paths[0] ?? null;
  render();
};

app.ontoolresult = (result) => {
  const sc = ((result as any)?.structuredContent ?? {}) as ShowPayload;
  showData = { ...showData, ...sc };
  const first = showData.paths?.[0] ?? null;
  selectedPath = selectedPath ?? first;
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

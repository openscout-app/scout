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
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();
const app = new App({ name: "Scout Show Preview", version: "0.2.0" }, {});

let showData: ShowPayload = {};
let selectedPath: string | null = null;
let preview: PreviewPayload | null = null;
let loadingPreview = false;
let notice: string | null = null;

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

async function selectFile(filePath: string) {
  selectedPath = filePath;
  if (showData.initialPreview?.path === filePath) {
    preview = showData.initialPreview;
    render();
    return;
  }
  loadingPreview = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_artifact_preview",
      arguments: { path: filePath, maxBytes: 16_000 },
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

  root.innerHTML = `
    <div class="card">
      <div class="head">
        <div class="head-left">
          <span class="title">${escapeHtml(displayTitle)}</span>
          ${showData.audience ? `<span class="meta-tag">${escapeHtml(showData.audience)}</span>` : ""}
        </div>
        <div class="head-right">
          ${selectedPath ? `<button class="btn btn-ghost" id="btn-tab" type="button">Open in Tab</button>` : ""}
          ${canOpenLinks ? `<button class="btn btn-ghost btn-icon-only" id="btn-url" type="button" title="Open ${escapeHtml(showData.url ?? "")}" aria-label="Open in Scout">${iconExternal()}</button>` : ""}
        </div>
      </div>

      ${showData.caption && showData.caption.trim() !== displayTitle ? `<div class="inspector-copy">${escapeHtml(showData.caption)}</div>` : ""}
      ${notice ? `<div class="info-strip"><span>${escapeHtml(notice)}</span></div>` : ""}

      ${
        paths.length > 0
          ? `<div class="flight-meta-row">
              <div class="files">
                ${paths
                  .map(
                    (p, idx) =>
                      `<button class="pill ${selectedPath === p ? "pill-active" : ""}" data-path-idx="${idx}" type="button" title="${escapeHtml(p)}">${escapeHtml(basename(p))}</button>`,
                  )
                  .join("")}
              </div>
              ${
                preview && !loadingPreview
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
        loadingPreview
          ? `<div class="preview-box"><div class="empty">Loading preview…</div></div>`
          : preview
            ? `<div class="preview-box">
                ${
                  !preview.ok
                    ? `<div class="err-quote">${escapeHtml(preview.error ?? "Unable to preview.")}</div>`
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

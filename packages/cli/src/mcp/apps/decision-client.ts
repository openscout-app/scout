import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";

type DecisionOption = string | { id?: string; label?: string; title?: string; description?: string };

type DecisionItem = {
  id?: string;
  questionId?: string;
  taskId?: string;
  state?: string;
  status?: string;
  kind?: string;
  agent?: string;
  senderId?: string;
  question?: string;
  prompt?: string;
  title?: string;
  summary?: string;
  context?: string;
  answer?: string;
  options?: DecisionOption[];
  card?: {
    kind?: string;
    title?: string;
    summary?: string;
    prompt?: string;
    options?: DecisionOption[];
  };
};

const app = new App({ name: "Scout Operator Decisions", version: "0.4.0" }, {});

let showAll = false;
let decisions: DecisionItem[] = [];
let loading = false;
let notice: string | null = null;

function esc(text: string): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function decisionState(d: DecisionItem): string {
  return String(d.state || d.status || "open").toLowerCase();
}

function toneFor(state: string): "ok" | "warn" | "err" | "muted" {
  if (state === "open" || state === "needs_material" || state === "pending") return "warn";
  if (state === "answered" || state === "approved") return "ok";
  if (state === "denied" || state === "failed") return "err";
  return "muted";
}

function optionLabel(opt: DecisionOption): string {
  if (typeof opt === "string") return opt;
  return opt.label || opt.title || opt.id || "Option";
}

async function refresh(nextAll?: boolean) {
  if (typeof nextAll === "boolean") showAll = nextAll;
  loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_decisions_snapshot",
      arguments: { all: showAll },
    });
    const sc = (res as any)?.structuredContent;
    if (sc && typeof sc === "object") {
      decisions = Array.isArray(sc.decisions) ? sc.decisions : sc.decision ? [sc.decision] : [];
    }
  } catch {
    notice = "Unable to refresh decisions.";
  } finally {
    loading = false;
    render();
  }
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canContext = Boolean(caps?.updateModelContext);
  const canMessage = Boolean(caps?.message);

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          <span class="title">Operator Decisions</span>
          <span class="muted-dim">${decisions.length} ${showAll ? "total" : "open"}</span>
        </div>
        <div class="head-right">
          <button class="pill ${!showAll ? "pill-active" : ""}" data-filter="open" type="button">Open</button>
          <button class="pill ${showAll ? "pill-active" : ""}" data-filter="all" type="button">All</button>
          <button class="btn btn-ghost btn-icon-only ${loading ? "btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh">
            <svg class="btn-icon ${loading ? "btn-spin" : ""}" viewBox="0 0 16 16" fill="none"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          decisions.length === 0
            ? `<div class="empty">No ${showAll ? "" : "open "}operator decision cards.</div>`
            : decisions
                .map((d, idx) => {
                  const id = d.id || d.questionId || d.taskId || `dec-${idx}`;
                  const state = decisionState(d);
                  const kind = d.card?.kind || d.kind || "decision";
                  const title = d.card?.title || d.title || d.question || d.prompt || `Decision ${id}`;
                  const body = d.card?.summary || d.card?.prompt || d.summary || d.context || "";
                  const options = d.card?.options ?? d.options ?? [];
                  const isOpen = state === "open" || state === "needs_material" || state === "pending";
                  return `
                    <div class="room-msg">
                      <div class="room-msg-head">
                        <div class="head-left">
                          <span class="dot dot-${toneFor(state)}"></span>
                          <span class="agent">${esc(title)}</span>
                          <span class="meta-tag">${esc(kind)}</span>
                          <span class="muted-dim">${esc(state)}</span>
                        </div>
                        <div class="inline-actions">
                          ${canContext ? `<button class="btn btn-ghost" data-attach-idx="${idx}" type="button">Attach</button>` : ""}
                        </div>
                      </div>
                      ${body && body !== title ? `<div class="inspector-copy">${esc(body)}</div>` : ""}
                      ${d.answer ? `<div class="muted">Answer: ${esc(d.answer)}</div>` : ""}
                      ${
                        isOpen && options.length && canMessage
                          ? `<div class="files" style="margin-top: 6px;">
                              ${options
                                .map((opt) => {
                                  const lbl = optionLabel(opt);
                                  return `<button class="btn" data-answer-id="${esc(id)}" data-answer-val="${esc(lbl)}" type="button">${esc(lbl)}</button>`;
                                })
                                .join("")}
                            </div>`
                          : ""
                      }
                    </div>
                  `;
                })
                .join("")
        }
      </div>
    </div>
  `;

  root.querySelectorAll<HTMLElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => void refresh(btn.dataset.filter === "all"));
  });
  document.getElementById("btn-refresh")?.addEventListener("click", () => void refresh());

  root.querySelectorAll<HTMLElement>("[data-answer-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.answerId ?? "";
      const val = btn.dataset.answerVal ?? "";
      void app.sendMessage({
        role: "user",
        content: [{ type: "text", text: `Answer Scout decision ${id}: ${val}` }],
      }).catch(() => {});
    });
  });

  root.querySelectorAll<HTMLElement>("[data-attach-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const d = decisions[Number(btn.dataset.attachIdx)];
      if (!d) return;
      void app.updateModelContext({
        content: [{ type: "text", text: `Scout decision:\n${JSON.stringify(d, null, 2)}` }],
      }).catch(() => {});
      notice = "Attached decision card to chat context.";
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
  decisions = Array.isArray(sc.decisions) ? sc.decisions : sc.decision ? [sc.decision] : [];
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

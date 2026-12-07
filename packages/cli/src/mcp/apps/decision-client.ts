import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { dot, esc, refreshButton, segRail } from "./ui-kit";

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
/** Decision id -> option label the operator picked in this session (sent to chat, awaiting the broker). */
const sentAnswers = new Map<string, string>();

function decisionState(d: DecisionItem): string {
  return String(d.state || d.status || "open").toLowerCase();
}

function toneFor(state: string): "ok" | "warn" | "err" | "muted" {
  if (state === "open" || state === "needs_material" || state === "pending") return "warn";
  if (state === "answered" || state === "approved") return "ok";
  if (state === "denied" || state === "failed") return "err";
  return "muted";
}

function isOpenState(state: string): boolean {
  return state === "open" || state === "needs_material" || state === "pending";
}

function decisionId(d: DecisionItem, idx: number): string {
  return d.id || d.questionId || d.taskId || `dec-${idx}`;
}

function renderDecision(d: DecisionItem, idx: number, canContext: boolean, canMessage: boolean): string {
  const id = decisionId(d, idx);
  const state = decisionState(d);
  const kind = d.card?.kind || d.kind || "decision";
  const title = d.card?.title || d.title || d.question || d.prompt || `Decision ${id}`;
  const body = d.card?.summary || d.card?.prompt || d.summary || d.context || "";
  const options = d.card?.options ?? d.options ?? [];
  const isOpen = isOpenState(state);
  const sent = sentAnswers.get(id);
  const who = d.agent || d.senderId || "";
  return `
    <article class="decision ${isOpen ? "decision-open" : "decision-settled"}" data-decision-idx="${idx}" tabindex="${isOpen && options.length && canMessage ? 0 : -1}" aria-label="${esc(title)}">
      <div class="decision-head">
        <div style="min-width:0;">
          <div class="decision-title">${esc(title)}</div>
          <div class="decision-meta">
            <span class="state-cell ${isOpen ? "state-open" : `tone-${toneFor(state)}`}">${dot(toneFor(state))}${esc(state.replaceAll("_", " "))}</span>
            <span>${esc(kind)}</span>
            ${who ? `<span>${esc(who)}</span>` : ""}
          </div>
        </div>
        ${canContext ? `<button class="btn btn-ghost" data-attach-idx="${idx}" type="button">Attach</button>` : ""}
      </div>
      ${body && body !== title ? `<div class="decision-body">${esc(body)}</div>` : ""}
      ${d.answer ? `<div class="decision-answer"><span class="kv-k">Answer</span><strong>${esc(d.answer)}</strong></div>` : ""}
      ${
        isOpen && options.length && canMessage
          ? `<div class="opt-row" role="group" aria-label="Answer options">
              ${options
                .map((opt, i) => {
                  const lbl = optionLabel(opt);
                  const desc = typeof opt === "string" ? "" : opt.description || "";
                  const picked = sent === lbl;
                  return `<button class="opt-btn ${picked ? "opt-sent" : ""}" data-answer-id="${esc(id)}" data-answer-val="${esc(lbl)}" type="button" ${sent && !picked ? "disabled" : ""} ${desc ? `title="${esc(desc)}"` : ""}>${i < 9 ? `<kbd class="opt-key">${i + 1}</kbd>` : ""}<span>${esc(lbl)}</span>${picked ? `<span class="meta-tag">sent</span>` : ""}</button>`;
                })
                .join("")}
            </div>`
          : ""
      }
    </article>
  `;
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
  const openIdx: number[] = [];
  const settledIdx: number[] = [];
  decisions.forEach((d, i) => (isOpenState(decisionState(d)) ? openIdx : settledIdx).push(i));

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          ${openIdx.length ? dot("warn") : ""}
          <span class="title">Operator Decisions</span>
          <span class="head-sub">${openIdx.length} open${showAll && settledIdx.length ? ` · ${settledIdx.length} settled` : ""}</span>
        </div>
        <div class="head-right">
          ${segRail([
            { key: "open", label: "Open", active: !showAll, attr: "data-filter" },
            { key: "all", label: "All", active: showAll, attr: "data-filter" },
          ])}
          ${refreshButton(loading)}
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          decisions.length === 0
            ? `<div class="empty">${showAll ? "No operator decision cards." : "Nothing waiting on you. Open asks will land here."}</div>`
            : `<div class="decision-list">
                ${openIdx.map((i) => renderDecision(decisions[i]!, i, canContext, canMessage)).join("")}
                ${settledIdx.length ? `<div class="decision-divider">Settled · ${settledIdx.length}</div>` : ""}
                ${settledIdx.map((i) => renderDecision(decisions[i]!, i, canContext, canMessage)).join("")}
              </div>`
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
      sentAnswers.set(id, val);
      notice = `Sent "${val}" to chat for ${id}.`;
      render();
      void app.sendMessage({
        role: "user",
        content: [{ type: "text", text: `Answer Scout decision ${id}: ${val}` }],
      }).catch(() => {});
    });
  });

  // Digit keys pick an option on the focused open card.
  root.querySelectorAll<HTMLElement>("[data-decision-idx]").forEach((card) => {
    card.addEventListener("keydown", (e) => {
      if (e.target !== card || e.metaKey || e.ctrlKey || e.altKey) return;
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1 || n > 9) return;
      const opt = card.querySelectorAll<HTMLButtonElement>(".opt-btn")[n - 1];
      if (opt && !opt.disabled) {
        e.preventDefault();
        opt.click();
      }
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

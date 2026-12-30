/**
 * The Decision card (`ui://scout/decision.html`), shown by `decision_read`.
 *
 * It answers "what must I decide": the first open ask with its real options as
 * text. `decision_read` is read-only, so the card never records an answer:
 * Discuss takes it to the chat, and Open inbox goes to where Scout records it.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { openCardLink } from "./work-link.ts";
import { Card, age, empty, esc, header, noRuntime, resultText, runtimeUnavailable, skeleton } from "./card.ts";

type Option = { key?: string; label?: string; result?: string };
type View = {
  id: string;
  askedBy?: string;
  createdAt?: number;
  state?: "open" | "needs_material" | "answered" | "defaulted" | "closed";
  plain?: { question?: string; options?: string[]; because?: string; defaultAction?: string };
  card?: {
    kind?: "decision" | "permission";
    question?: string;
    options?: Option[];
    action?: { summary?: string };
    where?: string;
    reason?: string;
    answers?: Array<{ kind?: string; label?: string }>;
  };
  answer?: { answer?: string; text?: string; at?: number; by?: "operator" | "default" };
};

let views: View[] | null = null;
let failure: { text: string; down: boolean } | null = null;

const card = new Card("Decision", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isOpen(v: View): boolean {
  return v.state === "open" || v.state === "needs_material";
}

function question(v: View): string {
  return str(v.card?.question) ?? str(v.plain?.question) ?? str(v.card?.action?.summary) ?? "A decision is waiting.";
}

function options(v: View): Array<{ label: string; result: string | null }> {
  if (v.card?.kind === "permission" && Array.isArray(v.card.answers)) {
    return v.card.answers.map((a) => ({ label: str(a.label) ?? str(a.kind) ?? "Answer", result: null }));
  }
  if (Array.isArray(v.card?.options) && v.card!.options!.length) {
    return v.card!.options!.map((o) => ({ label: str(o.label) ?? str(o.key) ?? "Option", result: str(o.result) }));
  }
  return (v.plain?.options ?? []).filter((o) => typeof o === "string" && o.trim()).map((o) => ({ label: o.trim(), result: null }));
}

function answerText(v: View): string | null {
  const a = v.answer;
  if (!a) return null;
  const said = str(a.text) ?? str(a.answer);
  if (!said) return null;
  return `${said}${a.by === "default" ? " (default)" : ""}${typeof a.at === "number" ? ` · ${age(a.at)} ago` : ""}`;
}

function draw(): string {
  if (failure) {
    if (failure.down) return noRuntime(card, "Decisions");
    return header("Decision") + empty("Scout could not read decisions.", failure.text) + card.footer(null, [openInbox()]);
  }
  if (!views) return header("Decision", null, "reading…") + skeleton(2);
  const open = views.filter(isOpen);
  const shown = open[0] ?? (views.length === 1 ? views[0] : null);
  if (!shown) {
    return header("Decision") + empty("Nothing to decide.", "No operator asks are open.") + card.footer(null, [openInbox()]);
  }
  const settled = !isOpen(shown);
  const because = str(shown.plain?.because) ?? str(shown.card?.reason);
  const opts = options(shown);
  let body = `<div class="c-q">${esc(question(shown))}</div>`;
  if (because) body += `<div class="c-ctx">${esc(because)}</div>`;
  if (settled) {
    const said = answerText(shown);
    body += `<dl class="c-kv"><dt>Answer</dt><dd>${esc(said ?? shown.state ?? "settled")}</dd></dl>`;
  } else if (opts.length) {
    body += `<ol class="c-opts">${opts
      .slice(0, 5)
      .map((o) => `<li><b>${esc(o.label)}</b>${o.result ? ` — ${esc(o.result)}` : ""}</li>`)
      .join("")}</ol>`;
  }
  const more = open.length - (settled ? 0 : 1);
  const note = more > 0 ? `${more} more waiting` : null;
  return header("Decision", str(shown.askedBy), settled ? shown.state ?? null : age(shown.createdAt))
    + body
    + card.footer(note, [
      !settled && card.can("message")
        ? { id: "discuss", label: "Discuss", primary: true, run: () => card.say(`Help me decide on Scout decision ${shown.id}.`) }
        : null,
      openInbox(),
    ]);
}

function openInbox() {
  const url = card.page("/inbox");
  return card.linkable(url) ? { id: "inbox", label: "Open inbox", run: () => openCardLink(card, url) } : null;
}

card.start({
  result: (result: CallToolResult) => {
    if (result.isError) {
      failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    } else {
      failure = null;
      const sc = (result.structuredContent ?? {}) as { decisions?: View[]; decision?: View };
      views = Array.isArray(sc.decisions) ? sc.decisions : sc.decision ? [sc.decision] : [];
    }
    card.render();
  },
});

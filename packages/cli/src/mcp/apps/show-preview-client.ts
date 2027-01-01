/**
 * The Preview card (`ui://scout/show-preview.html`), shown by `show`.
 *
 * It answers "look at this": the title, the first block of what was shown and
 * one question. "Looks good" says so in the chat; "Open page" opens the show
 * when it has a URL. Codex Canvas keeps its feedback form, which sends only
 * when the user presses Send. Removal and restoration get a receipt instead
 * of a publication preview, including on dry runs.
 */
import type { CallToolResult, ToolInput } from "./host-bridge.ts";
import { openCardLink, workLink } from "./work-link.ts";
import { Card, age, empty, esc, header, plural, resultText, skeleton } from "./card.ts";

type Preview = { ok?: boolean; kind?: string; name?: string; ext?: string; dataUri?: string; content?: string; truncated?: boolean; lineCount?: number };
type Show = {
  id?: string;
  url?: string;
  title?: string;
  caption?: string;
  paths?: string[];
  questions?: string[];
  audience?: string;
  createdAt?: number;
  initialPreview?: Preview;
  shared?: { link?: string; with?: string; expires?: number | null };
  shareError?: string;
};

type View = { show: Show } | { status: string; outcome: string; id: string; count: number } | { error: string };

let pending: ToolInput["arguments"];
let view: View | null = null;
let feedback = "";
let notice: string | null = null;
let sending = false;

const card = new Card("Preview", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// All show calls share this resource. A host may replay the result without
// the input; only the receipt can tell us whether anything actually changed.
function readResult(result: CallToolResult, args: Record<string, unknown> = {}): View {
  const data = result.structuredContent ?? {};
  if (result.isError || data.error !== undefined) return { error: resultText(result, 240) || "Scout did not answer." };
  const { removed, changed, dryRun, count } = data;
  const id = str(data.id);
  const requested = args.remove !== undefined || args.restore !== undefined || args.dryRun !== undefined;
  if (requested || removed !== undefined || changed !== undefined || dryRun !== undefined) {
    const mismatch = requested && (id !== (removed ? args.remove : args.restore) || dryRun !== (args.dryRun ?? false));
    if (mismatch || !id || id === "show" || typeof removed !== "boolean" || typeof changed !== "boolean"
      || typeof dryRun !== "boolean" || typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      return { error: "Scout did not confirm the requested visibility change." };
    }
    const status = dryRun ? "Dry run" : changed ? "Applied" : "Unchanged";
    const outcome = !changed ? (removed ? "Already removed" : "Already visible")
      : dryRun ? (removed ? "Would remove from Artifacts" : "Would restore to Artifacts")
      : removed ? "Removed from Artifacts" : "Restored to Artifacts";
    return { status, outcome, id, count };
  }
  if (!Array.isArray(data.paths) && !data.initialPreview && !str(data.url) && !str(data.title) && !str(data.caption)) {
    return { error: "Scout did not return anything to review." };
  }
  const show: Show = {
    title: str(args.title) ?? undefined,
    caption: str(args.caption) ?? undefined,
    questions: Array.isArray(args.questions) ? args.questions : undefined,
    audience: str(args.audience) ?? undefined,
    ...data,
    id: id && id !== "show" ? id : undefined,
  };
  return { show };
}

function idLine(id: string): string {
  return `<div class="c-cap">Show ID <span class="c-sel">${esc(id)}</span></div>`;
}

function title(s: Show): string {
  const t = str(s.title);
  if (t && !/^[0-9a-f-]{32,36}$/iu.test(t)) return t;
  return str(s.caption)?.split("\n")[0] ?? str(s.paths?.[0])?.split("/").pop() ?? str(s.id) ?? "Preview";
}

function block(p: Preview | undefined): string {
  if (!p) return "";
  if (p.kind === "image" && typeof p.dataUri === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/u.test(p.dataUri)) {
    return `<img class="c-shot" alt="${esc(p.name ?? "Preview")}" src="${esc(p.dataUri)}">`;
  }
  if (p.kind === "text" && typeof p.content === "string") {
    if (p.ext === ".json" && /\.arc\.json$/u.test(p.name ?? "")) {
      return `<div class="c-cap">Diagram · ${esc(p.name ?? "")}. Open the page to see it.</div>`;
    }
    const lines = p.content.split("\n");
    const head = lines.slice(0, 12).join("\n");
    return `<div class="c-code">${esc(head)}</div>${lines.length > 12 ? `<div class="c-cap">${esc(`${p.name ?? "File"} · ${lines.length} lines`)}</div>` : ""}`;
  }
  return p.name ? `<div class="c-cap">${esc(p.name)}</div>` : "";
}

function canvasForm(s: Show): string {
  if (!card.can("message") || !(s.questions?.length)) return "";
  return `<form class="c-form" data-feedback>`
    + `<input class="c-input" name="feedback" maxlength="2000" required placeholder="Add feedback…" value="${esc(feedback)}" aria-label="Feedback">`
    + `<button type="submit" class="c-btn pri"${sending ? " disabled" : ""}>Send to chat</button></form>`;
}

function draw(): string {
  if (!view) return header("Show", null, "opening…") + skeleton(2);
  if ("error" in view) return header("Show") + empty("Show result unavailable.", view.error) + card.footer(null, []);
  if ("status" in view) {
    return header("Show", view.status)
      + `<div class="c-title">${esc(view.outcome)}</div>` + idLine(view.id)
      + card.footer(`${plural(view.count, "item")} · Files unchanged`, []);
  }
  const s = view.show;
  const canvas = s.audience === "Canvas";
  const q = str(s.questions?.[0]);
  const headline = title(s);
  let body = `<div class="c-title">${esc(headline)}</div>`;
  if (s.id && s.id !== headline) body += idLine(s.id);
  const caption = str(s.caption);
  if (caption && caption.split("\n")[0] !== headline) body += `<div class="c-ctx">${esc(caption.slice(0, 280))}</div>`;
  body += block(s.initialPreview);
  if (q) body += `<div class="c-q">${esc(q)}</div>`;
  const link = workLink({ workUrl: str(s.shared?.link) });
  if (link) body += `<div class="c-cap">Shared with ${esc(str(s.shared?.with) ?? "your team")}${s.shared?.expires ? ` until ${esc(new Date(s.shared.expires).toLocaleDateString())}` : ""}</div>`;
  else if (str(s.shareError)) body += `<div class="c-cap">Not shared. ${esc(str(s.shareError)!)}</div>`;
  const more = (s.questions?.length ?? 0) > 1 ? `${(s.questions?.length ?? 1) - 1} more question${(s.questions?.length ?? 2) > 2 ? "s" : ""}` : null;
  if (canvas) {
    return header("Preview", "Canvas") + body + canvasForm(s) + card.footer(notice ?? more, []);
  }
  const page = workLink({ workUrl: str(s.url) });
  return header("Preview", str(s.audience) === "pair" ? null : str(s.audience), s.createdAt ? age(s.createdAt) : null)
    + body
    + card.footer(notice ?? more, [
      card.can("message") ? { id: "good", label: "Looks good", run: () => card.say(`Looks good: "${headline}".`) } : null,
      link ? { id: "shared", label: "Open shared link", run: () => openCardLink(card, link) } : null,
      page ? { id: "open", label: "Open page", primary: true, run: () => openCardLink(card, page) } : null,
    ]);
}

async function submit(): Promise<void> {
  const text = feedback.trim();
  if (!text || !view || !("show" in view) || sending) return;
  const current = view;
  sending = true;
  card.render();
  const sent = await card.say(`Feedback on ${title(current.show)}: ${text}`);
  sending = false;
  if (view === current) {
    if (sent) feedback = "";
    notice = sent ? "Feedback sent to chat." : "Could not send. Copy your feedback into chat.";
  }
  card.render();
}

document.addEventListener("input", (event) => {
  const input = event.target as HTMLInputElement | null;
  if (input?.name === "feedback") feedback = input.value;
});
document.addEventListener("submit", (event) => {
  if (!(event.target as HTMLElement | null)?.closest("[data-feedback]")) return;
  event.preventDefault();
  void submit();
});

card.start({
  input: (params: ToolInput) => {
    pending = params.arguments;
    view = null;
    card.render();
  },
  result: (result: CallToolResult) => {
    view = readResult(result, pending);
    pending = undefined;
    feedback = "";
    notice = null;
    card.render();
  },
});

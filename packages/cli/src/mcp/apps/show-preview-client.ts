/**
 * The Preview card (`ui://scout/show-preview.html`), shown by `show`.
 *
 * It answers "look at this": the title, the first block of what was shown and
 * one question. "Looks good" says so in the chat; "Open page" opens the show
 * when it has a URL. Codex Canvas keeps its feedback form, which sends only
 * when the user presses Send.
 */
import type { CallToolResult, ToolInput } from "./host-bridge.ts";
import { Card, age, empty, esc, header, resultText, skeleton } from "./card.ts";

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
};

let show: Show | null = null;
let failure: string | null = null;
let feedback = "";
let notice: string | null = null;
let sending = false;

const card = new Card("Preview", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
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
  if (failure) return header("Preview") + empty("Scout could not show this.", failure) + card.footer(null, []);
  if (!show) return header("Preview", null, "opening…") + skeleton(2);
  const s = show;
  const canvas = s.audience === "Canvas";
  const q = str(s.questions?.[0]);
  let body = `<div class="c-title">${esc(title(s))}</div>`;
  const caption = str(s.caption);
  if (caption && caption.split("\n")[0] !== title(s)) body += `<div class="c-ctx">${esc(caption.slice(0, 280))}</div>`;
  body += block(s.initialPreview);
  if (q) body += `<div class="c-q">${esc(q)}</div>`;
  const more = (s.questions?.length ?? 0) > 1 ? `${(s.questions?.length ?? 1) - 1} more question${(s.questions?.length ?? 2) > 2 ? "s" : ""}` : null;
  if (canvas) {
    return header("Preview", "Canvas") + body + canvasForm(s) + card.footer(notice ?? more, []);
  }
  const page = str(s.url);
  return header("Preview", str(s.audience) === "pair" ? null : str(s.audience), s.createdAt ? age(s.createdAt) : null)
    + body
    + card.footer(notice ?? more, [
      card.can("message") ? { id: "good", label: "Looks good", run: () => card.say(`Looks good: "${title(s)}".`) } : null,
      page ? { id: "open", label: "Open page", primary: true, run: () => card.open(page) } : null,
    ]);
}

async function submit(): Promise<void> {
  const text = feedback.trim();
  if (!text || !show || sending) return;
  sending = true;
  card.render();
  const sent = await card.say(`Feedback on ${title(show)}: ${text}`);
  sending = false;
  if (sent) {
    feedback = "";
    notice = "Feedback sent to chat.";
  } else {
    notice = "Could not send. Copy your feedback into chat.";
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
    const a = (params.arguments ?? {}) as Record<string, unknown>;
    show = {
      title: str(a.title) ?? undefined,
      caption: str(a.caption) ?? undefined,
      questions: Array.isArray(a.questions) ? (a.questions as string[]) : undefined,
      audience: str(a.audience) ?? undefined,
    };
    card.render();
  },
  result: (result: CallToolResult) => {
    if (result.isError) {
      failure = resultText(result, 240) || "Scout did not answer.";
    } else {
      failure = null;
      show = { ...(show ?? {}), ...((result.structuredContent ?? {}) as Show) };
    }
    card.render();
  },
});

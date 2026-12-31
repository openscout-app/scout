/** Draws a session brief: the Session Peek card and the detail under an open Radar row. */
import { briefNotice, briefSteps, commandName, humanText, isRedacted, newWords, sameText, splitLead, type BriefNotice, type BriefStep } from "./brief-text.ts";
import { age, plural } from "./card.ts";
import { CHEV, ctrl } from "./coin.ts";
import { esc } from "./ui-kit.ts";

export type Activity = { state?: string; lastActivityAt?: number | null; ageSeconds?: number | null };
export type Brief = {
  identity?: { nodeId?: string; harness?: string; nativeSessionId?: string };
  title?: string | null; cwd?: string | null; activity?: Activity;
  workspace?: { repoRoot?: string | null; repoName?: string | null; branch?: string | null; changedCount?: number; dirtyFiles?: string[] };
  goal?: string | null; latestIntent?: string | null; recentActions?: unknown[]; blockers?: string[];
};

export type BriefBody = {
  brief?: Brief;
  /** The title shown above this body, so the body does not repeat it. */
  title: string;
  state?: string;
  /** Row values that stand in until the brief is read. */
  goal?: string | null; headline?: string | null; blockers?: string[];
  loading?: boolean; error?: string | null;
  /** Null follows the content: open only when there is no statement of work to show. */
  open: boolean | null;
  build?: string | null;
  /** Ready-made controls for the right side of the footer. */
  actions: string;
};

/** Prose with its code spans, and without other Markdown marks. Never for a command or a request: those stay literal. */
const inline = (text: string) => text.split(/(`[^`]+`)/).map((part) => /^`[^`]+`$/.test(part)
  ? `<code>${esc(part.slice(1, -1))}</code>`
  : esc(part.replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1").replace(/\*\*|`/g, ""))).join("");

const fact = (label: string, value: string, clamp = false) => `<div><dt>${esc(label)}</dt><dd${clamp ? ' class="sb-clamp"' : ""}>${value}</dd></div>`;

/** A second request, as exact as the first. */
const also = (n: BriefNotice) => fact("Also", `<span class="sb-exact">${n.label ? `<span class="sb-quiet">${esc(n.label)}</span> ` : ""}${esc(n.text)}</span>`);

function filesHtml(files: string[], total: number): string {
  if (!files.length) return esc(plural(total, "file"));
  const base = (path: string) => path.split("/").at(-1);
  const shown = files.slice(0, 8).map((path) => {
    const name = files.some((other) => other !== path && base(other) === base(path)) ? path.split("/").slice(-2).join("/") : base(path);
    return `<code title="${esc(path)}">${esc(name)}</code>`;
  });
  return shown.join(", ") + (total > shown.length ? ` <span class="sb-quiet">and ${total - shown.length} more</span>` : "");
}

function stepsHtml(steps: BriefStep[]): string {
  let last = "";
  return `<ol class="sb-facts" aria-label="Recent steps, newest first">${steps.map((step) => {
    // An age shows where it changes, so a burst of steps reads as one moment.
    const when = typeof step.at === "number" ? age(step.at) : "", time = when && when !== last ? `<time>${esc(when)}</time>` : "";
    last = when || last;
    const note = [step.status === "failed" ? "<b>failed</b>" : step.status === "running" && !step.verb ? "running" : "", time].filter(Boolean).join(" · ");
    const text = esc(step.text), times = step.count > 1 ? ` <span class="sb-quiet">×${step.count}</span>` : "";
    const body = `${step.prose ? `<span${step.vague ? ' class="sb-quiet"' : ""}>${text}</span>` : `<code>${text}</code>`}${times}`;
    return `<li${step.full === step.text ? "" : ` title="${esc(step.full)}"`}>${step.verb ? `<span class="sb-verb">${step.verb}</span><span>${body}</span>` : `<span class="sb-prose">${body}</span>`}<span class="sb-when">${note}</span></li>`;
  }).join("")}</ol>`;
}

/** What the disclosure holds. A step in progress is named, because it says why the session is quiet. */
function digest(steps: BriefStep[], changed: number, others: number, state?: string): string {
  const now = steps[0], count = steps.reduce((sum, step) => sum + step.count, 0);
  const activity = now?.status === "running" && state === "working" && now.verb
    ? `${now.verb} ${now.verb === "Running" && !now.prose ? commandName(now.text) : now.text}`
    : now?.status === "failed" && state !== "errored" ? "Last step failed" : count ? plural(count, "recent step") : null;
  return [others ? plural(others, "more request") : null, activity, changed ? `${plural(changed, "file")} changed` : null].filter(Boolean).join(" · ") || "First ask";
}

export function briefBody(d: BriefBody): { html: string; open: boolean } {
  const b = d.brief, state = b?.activity?.state ?? d.state, rawIntent = b ? b.latestIntent : d.headline;
  const folders = [b?.cwd, b?.workspace?.repoRoot];
  const blockers = b?.blockers?.length ? b.blockers : d.blockers ?? [];
  const stopped = state === "waiting_for_approval" || state === "errored";
  // A failed step in a session that carries on is one line among its steps, not an alert.
  const notices = blockers.map((line) => briefNotice(line, state === "errored", folders)).filter((n) => n !== null).filter((n) => stopped || n.tone === "ask");
  const [notice, ...others] = notices;

  const goal = humanText(b?.goal ?? d.goal), said = humanText(rawIntent);
  // A reply that ends with the question it asks: the question already stands above.
  const told = said && notice?.text && said.endsWith(notice.text) ? humanText(said.slice(0, -notice.text.length)) : said;
  const intent = newWords(newWords(told, d.title), notice?.text);
  const goalIsNew = !sameText(goal, d.title) && !sameText(goal, said);
  const now = intent ?? (goalIsNew && !said ? goal : null);
  const [lead, rest] = now ? splitLead(now) : [null, null];
  const ask = goalIsNew && goal !== now ? goal : null;
  // A title is often the first ask cut short. The full ask stays one click away.
  const fullAsk = !ask && goal && sameText(goal, d.title) && !sameText(goal, said) && goal.length > d.title.length + 8 ? goal : null;

  const steps = briefSteps(b?.recentActions ?? [], folders).reverse();
  const changed = b?.workspace?.changedCount ?? 0;
  const more = steps.length > 0 || changed > 0 || others.length > 0 || Boolean(fullAsk);
  const open = more && (d.open ?? (!now && !notice));
  const clamp = more && !open;
  const p = (cls: string, html: string, clamped = false) => `<p class="${cls}${clamped ? " sb-clamp" : ""}">${html}</p>`;

  const words = lead
    ? notice?.tone === "ask" ? p("sb-rest", inline(now ?? lead), clamp) : p("sb-now", inline(lead)) + (rest ? p("sb-rest", inline(rest), clamp) : "")
    : b && !notice && !said ? p("sb-dim", isRedacted(rawIntent) ? "The latest update is redacted." : "No recent update to show.") : "";
  const facts = (list: string[]) => list.length ? `<dl class="sb-facts">${list.join("")}</dl>` : "";
  const alert = notice ? `<div class="sb-ask${notice.tone === "bad" ? " sb-bad" : ""}">${notice.label ? `<b>${esc(notice.label)}</b>` : ""}${notice.text ? `<p class="sb-exact">${esc(notice.text)}</p>` : ""}</div>` : "";
  const label = more ? digest(steps, changed, others.length, state) : "";
  const toggle = more ? ctrl("detail", `${open ? "Hide" : "Show"} details: ${label}`, "sb-toggle", `<span>${esc(label)}</span>${CHEV}`, ` aria-expanded="${open}"`) : "";
  const build = d.build ? `<span>${esc(d.build)}</span>` : "";

  const html = `<div class="sb-body">${alert}${words}${ask ? facts([fact("First ask", inline(ask), clamp)]) : ""}`
    + (d.loading && !b ? p("sb-dim", "Reading session…") : "")
    + (d.error ? `<p class="sb-dim" role="status">${esc(d.error)}</p>` : "")
    + (toggle || build || d.actions ? `<footer class="sb-ft">${toggle}${build}${d.actions ? `<span class="sb-acts">${d.actions}</span>` : ""}</footer>` : "")
    + (open ? `<div class="sb-more">${facts([
      ...(fullAsk ? [fact("First ask", inline(fullAsk))] : []),
      ...others.map(also),
      ...(changed ? [fact("Changed", filesHtml(b?.workspace?.dirtyFiles ?? [], changed))] : []),
    ])}${steps.length ? stepsHtml(steps) : ""}</div>` : "")
    + "</div>";
  return { html, open };
}

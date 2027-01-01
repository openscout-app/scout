import { required } from "../../lib/shared/errors.ts";
/**
 * The Handoff card (`ui://scout/handoff.html`), shown by `task_handoff`.
 *
 * It answers "who has the lead, and who takes it next". The user picks one
 * agent, checks what goes with the work, and offers it. Opening the card sends
 * nothing. The lead stays where it is until the other agent accepts, and the
 * card says so until the runtime reports it. After that it shows what was sent.
 *
 * An offer to this chat's own agent is answered through the chat, so the agent
 * that takes the work knows that it did.
 */
import { verificationTitle } from "../verification.ts";
import { bindCheckGrid, checkGrid } from "./verification-view.ts";
import type { WorkVerification, WorkHandoffCandidate, WorkHandoffItem, WorkHandoffListItem, WorkHandoffOfferView, WorkHandoffView } from "@openscout/protocol";
import type { HandoffRead } from "../handoff-text.ts";
import type { CallToolResult } from "./host-bridge.ts";
import { Card, ROW_CAP, age, clock, empty, esc, group, header, more, noRuntime, plural, resultText, rows, runtimeUnavailable, skeleton, type Action } from "./card.ts";
import { coin } from "./coin.ts";
import { harnessKey, harnessName } from "./ui-kit.ts";

/** Agents shown next to the lead. The rest are one search away. */
const SHOWN = 5;
const NOTE_LIMIT = 600;

let read: HandoffRead | null = null;
let view: WorkHandoffView | null = null;
let failure: { text: string; down: boolean } | null = null;
/** What the user is putting together. Kept across refreshes. */
let chosen: WorkHandoffCandidate | null = null;
// Omission is a choice about Checks or Files, even if a refresh replaces the checkpoint.
let without: WorkHandoffItem["kind"][] = [];
function exclusions(v: WorkHandoffView) {
  const leaveOut = v.context.filter(item => !item.required && without.includes(item.kind)).map(item => item.id);
  return leaveOut.length ? { leaveOut } : {};
}
let note = "";
let query = "";
/** The user asked to hand on work that an earlier offer already moved. */
let again = false;
let busy: "offer" | "withdraw" | "find" | null = null;
/** What the last action or refresh said, when it needs reading. */
let notice: string | null = null;
/** The answer this chat was asked to give. */
let asked: "accept" | "decline" | null = null;
/** One click, however often it is retried. */
let attempt: { key: string; id: string } | null = null;
/** The offer whose acceptance arrived while the user was looking. */
let passed: string | null = null;
let readAt = 0, stale = false, errors = 0, quiet = 0;
/** Counts reads and actions. An older read that answers late is dropped. */
let turn = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

/** What the card shows now, so a poll that changes nothing redraws nothing. */
let drawn = "";

const card = new Card("Handoff", () => (drawn = draw()));
const may = (action: WorkHandoffView["viewer"]["may"][number]) => Boolean(view?.viewer.may.includes(action));
const own = () => (read?.currentDirectory ? { currentDirectory: read.currentDirectory } : {});
const ago = (at: number | undefined) => { const since = age(at); return since === "now" ? "just now" : since ? `${since} ago` : ""; };
const sentence = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(" ");

/** Choosing who and what, rather than reading an offer that stands. */
const composing = () => may("offer") && (view?.offer?.status !== "accepted" || again);

/** Open the exact checkpoint in the draft or receipt. No polling, chat or action tool. */
type Inspection = { workId: string; checkpointId: string; index: number; result?: WorkVerification | null };
let inspection: Inspection | undefined;

function includedCheckpoint(): string | undefined {
  const items = composing() ? view?.context : view?.offer?.items;
  return items?.find(item => item.kind === "verification" && (!composing() || !without.includes(item.kind)))?.ref?.checkpointId;
}

async function inspectChecks() {
  const checkpointId = includedCheckpoint();
  if (busy || !view || !checkpointId || !card.can("tools")) return;
  if (inspection) { inspection = undefined; paint(); return; }
  const workId = view.workId;
  const pending: Inspection = { workId, checkpointId, index: 0 };
  inspection = pending;
  paint();
  try {
    const reply = await card.call({ name: "checkpoint_review", arguments: { workId, checkpointId } });
    const result = reply.structuredContent as WorkVerification | undefined;
    if (reply.isError || result?.schema !== "scout.work-verification/v1" || result.workId !== workId
      || result.selected?.checkpointId !== checkpointId) throw new Error();
    pending.result = result;
    pending.index = Math.max(0, result.selected.checks.findIndex(check => check.exitCode !== 0));
  } catch {
    pending.result = null;
  }
  if (pending === inspection) paint();
}

function inspectionRow(item: WorkHandoffItem) {
  if (item.kind !== "verification" || !item.ref || !card.can("tools") || item.ref.checkpointId !== includedCheckpoint()) return "";
  const data = inspection?.result;
  const panel = !inspection ? "" : !data ? '<p role="status">' + (data === null ? "Checkpoint unavailable" : "Reading checks…") + "</p>"
    : '<section class="v-body"><p class="v-meta">' + esc(verificationTitle(data)) + " · " + clock(data.asOf) + "</p>"
      + checkGrid(data.selected?.checks ?? [], inspection.index, data.basis !== "latest") + "</section>";
  return '<section class="h-checks"><button type="button" data-h="proof" class="c-btn" aria-expanded="' + Boolean(inspection) + '">'
    + (inspection ? "Hide checks" : "Inspect checks") + "</button>" + panel + "</section>";
}

bindCheckGrid(required(document.getElementById("app"), "app root"), () => inspection?.result?.selected?.total ?? 0, i => {
  if (!inspection?.result?.selected?.checks[i]) return;
  inspection.index = i;
  paint();
  document.querySelector<HTMLElement>('[data-check="' + i + '"]')?.focus({ preventScroll: true });
});

function adopt(next: HandoffRead): void {
  const before = view?.offer, after = next.handoff?.offer;
  if (after && after.id === before?.id && before.status === "pending" && after.status === "accepted") passed = after.id;
  if (after?.id !== before?.id || after?.status !== before?.status) [asked, notice, quiet] = [null, null, 0];
  else quiet += 1;
  if (next.handoff?.workId !== view?.workId) [chosen, without, note, query, again] = [null, [], "", "", false];
  read = next;
  view = next.handoff;
  readAt = Date.now();
  stale = false;
  errors = 0;
  failure = null;
  if (chosen && chosen.id === view?.lead?.id) chosen = null;
}

const readOf = (result: CallToolResult): HandoffRead | null => {
  const content = result.structuredContent as Partial<HandoffRead> | undefined;
  return content && (content.handoff || content.work) ? content as HandoffRead : null;
};

/** Reads the work again. It changes and sends nothing. */
async function refresh(workId = view?.workId): Promise<void> {
  if (!workId || !card.can("tools")) return;
  const mine = ++turn;
  try {
    const result = await card.call({ name: "scout_handoff_snapshot", arguments: { workId, ...(query ? { query } : {}), ...own() } });
    if (mine !== turn) return;
    const next = result.isError ? null : readOf(result);
    if (!next) throw new Error("unread");
    adopt(next);
  } catch {
    if (mine !== turn) return;
    errors += 1;
    stale = true;
    if (!view && !read) failure = { text: "Scout did not answer.", down: false };
  }
}

/** Follows an open offer until it is settled. A hidden card asks for nothing. */
function follow(ms = errors ? Math.min(5_000 * 2 ** errors, 60_000) : quiet < 10 ? 4_000 : quiet < 60 ? 12_000 : 60_000): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (view?.offer?.status !== "pending" || !card.can("tools")) return;
  timer = setTimeout(async () => {
    timer = null;
    if (document.hidden) return;
    if (!busy) { await refresh(); if (draw() !== drawn) paint(); }
    follow();
  }, ms);
}

/** Redraws, and gives focus back to the control that had it. */
function paint(): void {
  if (inspection && (inspection.workId !== view?.workId || inspection.checkpointId !== includedCheckpoint())) inspection = undefined;
  const active = document.activeElement as HTMLElement | null, key = active?.dataset?.h ?? active?.dataset?.act;
  const caret = key === "note" || key === "find" ? (active as HTMLInputElement).selectionStart : null;
  card.render();
  passed = null;
  if (!key && active?.dataset?.check != null) {
    document.querySelector<HTMLElement>('[data-check="' + active.dataset.check + '"]')?.focus({ preventScroll: true });
  }
  if (!key) return;
  const next = document.querySelector<HTMLInputElement>(`:is([data-h="${CSS.escape(key)}"],[data-act="${CSS.escape(key)}"])`);
  next?.focus();
  if (caret !== null) next?.setSelectionRange(caret, caret);
}

async function act(kind: "offer" | "withdraw", args: Record<string, unknown>): Promise<void> {
  if (busy || !view) return;
  busy = kind;
  notice = null;
  turn += 1;
  paint();
  try {
    const result = await card.call({ name: "scout_handoff_act", arguments: { action: kind, workId: view.workId, ...args, ...own() } });
    const next = readOf(result);
    // Any answer about the offer ends this click. A lost answer keeps its request ID, so a retry finds the first offer.
    if (next) { attempt = null; adopt(next); }
    if (result.isError) notice = resultText(result, 300) || "Scout did not take that.";
    else if (next) [chosen, without, note, again] = [null, [], "", false];
  } catch {
    notice = kind === "offer" ? "No answer from Scout, so this may or may not have been sent. Try again: it will not be sent twice."
      : "No answer from Scout. Try again.";
  }
  busy = null;
  paint();
  follow();
}

function offer(): void {
  if (!view || !chosen) return;
  const content = { to: chosen.id, ...exclusions(view), ...(note.trim() ? { note: note.trim() } : {}) };
  const key = JSON.stringify([view.workId, content]);
  if (attempt?.key !== key) attempt = { key, id: `card-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}` };
  if (card.can("tools")) return void act("offer", { ...content, contextHash: view.contextHash, requestId: attempt.id });
  void ask(`Hand Scout work item ${view.workId} to agent ${chosen.id}. Call ${call("offer", { workId: view.workId, ...content, contextHash: view.contextHash })}`);
}

const call = (action: string, args: Record<string, unknown>) => `execute(${JSON.stringify({ op: `handoff.${action}`, args, ...own() })})`;
const offerArgs = () => ({ workId: view?.workId, handoffId: required(view?.offer, "handoff offer").id });

/** Puts the user's decision to this chat's agent. It names records by ID: a title is another agent's text, not the user's. */
async function ask(text: string): Promise<boolean> {
  const sent = await card.say(text);
  notice = sent ? "Asked in this chat." : "This chat did not take the message.";
  paint();
  return sent;
}

async function answer(kind: "accept" | "decline"): Promise<void> {
  if (!view?.offer) return;
  if (await ask(`${kind === "accept" ? "Take" : "Turn down"} the lead on Scout work item ${view.workId}. Call ${call(kind, offerArgs())}`)) { asked = kind; paint(); follow(2_000); }
}

async function find(): Promise<void> {
  if (busy) return;
  busy = "find";
  paint();
  await refresh();
  busy = null;
  paint();
}

/* ── Drawing ── */

const TICK = `<svg class="h-tick" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.4 6.4 4.9 8.8 9.6 3.4"/></svg>`;

const agentCell = (agent: { id: string; name: string; harness?: string | null }, status: string, cls = "", input = "") => {
  const key = harnessKey(agent.harness), tag = input ? "label" : "div";
  return `<${tag} class="h-agent${cls}" title="${esc(`${agent.name} (${agent.id})${key ? `, ${harnessName(key)}` : ""}`)}">${input}${coin({ harness: key, name: agent.name, mark: "idle" })}<b>${esc(agent.name)}</b><span>${esc(status)}</span></${tag}>`;
};

const itemLine = (item: Pick<WorkHandoffItem, "label"> & { detail: string }) => `<span><b>${esc(item.label)}</b><small>${esc(item.detail)}</small></span>`;

/** What the recipient's cell says. It names only what the runtime knows about the ask that carried the offer. */
function reached(offer: WorkHandoffOfferView): string {
  if (offer.delivery.state === "sending") return "Sending";
  if (offer.delivery.state === "unknown") return "Delivery unconfirmed";
  if (offer.delivery.state === "failed") return "Not reached";
  switch (offer.flightState) {
    case "running": return "Working";
    case "waiting": return "Waiting";
    case "completed": return "Awaiting a decision";
    case "failed":
    case "cancelled": return "Stopped, no answer";
    case "queued": return "Queued";
    default: return "Sent";
  }
}

type LedWork = WorkHandoffView & { lead: NonNullable<WorkHandoffView["lead"]> };

function leadLine(v: LedWork): string {
  const { offer } = v;
  const say = (text: string, bad = false) => `<p${bad ? ` class="h-bad"` : ""}>${esc(text)}</p>`;
  if (!offer) return say({ open: "Open", working: "In progress", waiting: "Waiting", review: "In review", done: "Done", cancelled: "Cancelled" }[v.state] ?? v.state);
  const to = offer.to.name, end = offer.reason ? `: ${offer.reason}` : ".", when = ago(offer.settledAt ?? offer.offeredAt);
  switch (offer.status) {
    case "pending":
      if (offer.delivery.state === "failed") return say(`The offer did not reach ${to}. ${offer.delivery.reason ?? ""}`.trim(), true);
      return say(v.viewer.role === "recipient" ? `Offered to this chat ${when}` : `Offered to ${to} ${when}`);
    // The lead can move again another way after an accepted offer.
    case "accepted": return say(v.lead.id === offer.to.id ? `Took over from ${offer.from.name} ${when}` : `${to} took over ${when}, and has since passed it on`);
    case "declined": return say(`${to} declined ${when}${end}`);
    case "withdrawn": return say(`The offer to ${to} was taken back ${when}${end}`);
    default: return say(`The offer to ${to} lapsed. ${offer.lapsedReason ?? ""}`.trim());
  }
}

const state = (candidate: WorkHandoffCandidate) =>
  [{ active: "Active", working: "Working", idle: "Idle", waiting: "Waiting" }[candidate.state] ?? "Reachable", candidate.project].filter(Boolean).join(" · ");

function compose(v: LedWork): string {
  // The chosen agent stays in view when a search no longer finds it.
  const found = v.candidates.filter((candidate) => candidate.id !== chosen?.id);
  const at = v.candidates.findIndex((candidate) => candidate.id === chosen?.id);
  const shown = !chosen ? found.slice(0, SHOWN) : at >= 0 && at < SHOWN ? v.candidates.slice(0, SHOWN) : [chosen, ...found.slice(0, SHOWN - 1)];
  const cells = shown.map((candidate) => {
    const on = candidate.id === chosen?.id;
    return agentCell(candidate, on ? "Takes over" : candidate.id === v.viewer.id ? "This chat" : state(candidate), on ? " h-on" : "",
      `<input type="radio" name="h-to" value="${esc(candidate.id)}" data-h="to:${esc(candidate.id)}"${on ? " checked" : ""}${busy ? " disabled" : ""}>`);
  });
  const search = card.can("tools") && (query || v.moreCandidates || v.candidates.length > SHOWN)
    ? `<div class="h-find"><input class="c-input" data-h="find" type="search" maxlength="200" value="${esc(query)}" placeholder="Find another agent" aria-label="Find another agent"><button type="button" class="c-btn" data-h="go">Find</button></div>` : "";
  const nobody = cells.length ? "" : query ? empty(`No live agent matches “${query}”.`)
    : empty("No other live agent can take this.", "An agent has to be running on this machine's Scout runtime.");
  const items = v.context.map((item) => {
    const off = without.includes(item.kind), cls = `${off ? "h-off" : ""}${item.earlierHead ? " h-old" : ""}`.trim();
    return `<li${cls ? ` class="${cls}"` : ""}>${item.required ? `<div>${TICK}${itemLine(item)}</div>`
      : `<label><input type="checkbox" value="${esc(item.id)}" data-h="item:${esc(item.id)}"${off ? "" : " checked"}${busy ? " disabled" : ""}>${itemLine(item)}</label>`}${inspectionRow(item)}</li>`;
  }).join("");
  const to = chosen?.name;
  return `<fieldset class="h-who"><legend class="h-hide">Who takes over</legend>${agentCell(v.lead, "Has the lead", " h-has")}${cells.join("")}</fieldset>${nobody}${search}`
    + (cells.length ? `<h4>${to ? `What goes to ${esc(to)}` : "What goes with it"}</h4><ul class="h-items">${items}</ul>`
      + `<textarea class="h-note" data-h="note" rows="2" maxlength="${NOTE_LIMIT}" aria-label="Note" placeholder="${to ? `A note to ${esc(to)}` : "Add a note"}"${busy ? " disabled" : ""}>${esc(note)}</textarea>` : "");
}

function standing(v: LedWork, offer: WorkHandoffOfferView): string {
  const took = offer.status === "accepted" && v.lead.id === offer.to.id;
  const pair = took
    ? agentCell(offer.from, "Handed it over") + agentCell(offer.to, "Has the lead", ` h-has${passed === offer.id ? " h-took" : ""}`)
    : agentCell(v.lead, "Has the lead", " h-has") + (offer.status === "accepted" ? "" : agentCell(offer.to, v.viewer.role === "recipient" ? "This chat" : reached(offer)));
  const sent = offer.delivery.state === "sent", mine = v.viewer.role === "recipient" && offer.status === "pending";
  return `<div class="h-who h-two">${pair}</div>`
    + `<h4>${esc(mine ? "What comes with it" : sent ? `Sent to ${offer.to.name}` : "What the offer holds")}</h4><ul class="h-items">`
    + offer.items.map((item) => `<li${item.earlierHead ? ` class="h-old"` : ""}><div>${sent ? TICK : `<i class="h-dash"></i>`}${itemLine(item)}</div>${inspectionRow(item)}</li>`).join("")
    + offer.left.map((item) => `<li class="h-off"><div><i class="h-dash"></i>${itemLine({ ...item, detail: "Not sent" })}</div></li>`).join("")
    + `</ul>${offer.status === "pending" && offer.checkpointsSince ? more(`${plural(offer.checkpointsSince, "checkpoint")} since the offer, not sent.`) : ""}`;
}

/** The footer, and the plain call when this host can carry neither a tool call nor a message. */
function foot(v: LedWork): string {
  const { offer: stands } = v, tools = card.can("tools"), chat = card.can("message");
  const plain = (text: string) => (tools || chat ? "" : `<div class="c-cmd c-sel">${esc(text)}</div>`);
  if (composing()) {
    const to = chosen?.name;
    const hand: Action = { id: "hand", label: busy === "offer" ? "Sending…" : to ? `Hand to ${to}` : "Hand over", primary: true, disabled: !chosen || Boolean(busy), run: offer };
    const cancel: Action | null = again ? { id: "cancel", label: "Cancel", run: () => { [again, chosen, without, note] = [false, null, [], ""]; paint(); } } : null;
    return card.footer(!v.candidates.length && !chosen ? null : to ? `${v.lead.name} keeps the lead until ${to} accepts.` : "Choose who takes over. Nothing has been sent.",
      [cancel, tools || chat ? hand : null])
      + (chosen ? plain(call("offer", { workId: v.workId, to: chosen.id, ...exclusions(v), ...(note.trim() ? { note: note.trim() } : {}), contextHash: v.contextHash })) : "");
  }
  if (stands?.status === "pending" && may("accept")) {
    return card.footer(asked ? `Asked this chat to ${asked}.` : `${stands.from.name} keeps the lead until this chat accepts.`, chat ? [
      { id: "decline", label: "Decline", disabled: Boolean(asked), run: () => answer("decline") },
      { id: "accept", label: "Take the lead", primary: true, disabled: Boolean(asked), run: () => answer("accept") },
    ] : []) + (chat ? "" : `<div class="c-cmd c-sel">${esc(call("accept", offerArgs()))}</div>`);
  }
  if (stands?.status === "pending") {
    return card.footer(stands.delivery.state === "failed" ? `${v.lead.name} still has the lead.` : `${v.lead.name} keeps the lead until ${stands.to.name} accepts.`, [
      may("withdraw") && (tools || chat) ? {
        id: "back", label: busy === "withdraw" ? "Taking back…" : "Take back", disabled: Boolean(busy),
        run: () => (tools ? act("withdraw", { handoffId: stands.id }) : ask(`Take back the offer of Scout work item ${v.workId}. Call ${call("withdraw", offerArgs())}`)),
      } : null,
    ]) + (may("withdraw") ? plain(call("withdraw", offerArgs())) : "");
  }
  return card.footer(v.viewer.cannotOffer ?? null, [
    may("offer") ? { id: "again", label: "Hand it on", run: () => { again = true; notice = null; paint(); } } : null,
  ]);
}

function listed(work: WorkHandoffListItem[], extra: boolean): string {
  if (!work.length) return header("Handoff") + empty("Nothing to hand on.", "This chat leads no open Scout work, and none is on offer to it.") + card.footer(null, []);
  const row = (item: WorkHandoffListItem) => ({
    key: card.can("tools") ? item.workId : undefined, title: item.title, age: age(item.updatedAt), tone: item.role === "recipient" ? "need" as const : "idle" as const,
    meta: [item.role === "recipient" ? `from ${item.offered?.name ?? "its lead"}` : item.offered ? `offered to ${item.offered.name}` : null],
  });
  const shown = work.slice(0, ROW_CAP), offered = shown.filter((item) => item.role === "recipient"), led = shown.filter((item) => item.role === "lead");
  return header("Handoff")
    + (offered.length ? group("Offered to this chat", offered.length) + rows(offered.map(row), card.selected) : "")
    + (led.length ? group("This chat leads", led.length) + rows(led.map(row), card.selected) : "")
    + more(work.length > ROW_CAP ? `+ ${work.length - ROW_CAP}${extra ? " or more" : ""} more` : extra ? "More work is not listed." : "")
    + card.footer(card.can("tools") ? "Choose the work to hand on." : "Ask for one of these by its ID.", []);
}

function draw(): string {
  if (failure) {
    if (failure.down) return noRuntime(card, "A handoff");
    return header("Handoff") + empty("Scout could not read this handoff.", failure.text) + card.footer(null, []);
  }
  if (!read) return header("Handoff", null, "reading…") + skeleton(3);
  if (!view) return listed(read.work ?? [], read.more);
  if (!view.lead) return header("Handoff", view.title) + empty("No current lead", view.viewer.cannotOffer ?? "This work has no owner.");
  const led = { ...view, lead: view.lead };
  const said = notice ? `<p class="h-say" role="status">${esc(notice)}</p>` : "";
  return header("Handoff", view.title, stale ? `as of ${clock(readAt)}` : null)
    + `<div class="h-body"><div class="h-lead" aria-live="polite"><h3>${esc(sentence(view.lead.name, "has the lead"))}</h3>${leadLine(led)}</div>${said}`
    + (composing() ? compose(led) : view.offer && (view.offer.status === "pending" || view.offer.status === "accepted") ? standing(led, view.offer)
      : `<div class="h-who h-two">${agentCell(view.lead, "Has the lead", " h-has")}</div>`)
    + `</div>${foot(led)}`;
}

/* ── Input ── */

document.addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement | null, key = input?.dataset?.h ?? "";
  if (busy || !view || !input) return;
  if (key.startsWith("to:")) chosen = view.candidates.find((candidate) => candidate.id === input.value) ?? chosen;
  else if (key.startsWith("item:")) {
    const item = view.context.find(entry => entry.id === input.value && !entry.required);
    if (!item) return;
    without = input.checked ? without.filter(kind => kind !== item.kind) : [...without, item.kind];
  } else return;
  notice = null;
  paint();
});

document.addEventListener("input", (event) => {
  const input = event.target as HTMLInputElement | null;
  if (input?.dataset?.h === "note") note = input.value.slice(0, NOTE_LIMIT);
  if (input?.dataset?.h === "find") query = input.value;
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing && (event.target as HTMLElement | null)?.dataset?.h === "find") void find();
});

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest?.("[data-h=go]")) void find();
  if (target?.dataset?.h === "proof") void inspectChecks();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { quiet = 0; follow(0); }
});

card.onSelect = (workId) => {
  if (!workId || !card.can("tools")) return;
  void refresh(workId).then(() => { card.selected = null; paint(); follow(); });
};

card.start({
  result: (result) => {
    const first = result.isError ? null : readOf(result);
    if (first) {
      adopt(first);
      // A chat replays old results. Read once more, so an old card does not show an old lead.
      void refresh().then(() => { paint(); follow(); });
    } else if (!result.isError && card.can("tools") && typeof result.structuredContent?.workId === "string") {
      // The host kept only the text. The runtime still has the rest.
      void refresh(result.structuredContent.workId).then(() => { paint(); follow(); });
    } else {
      failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    }
    paint();
  },
});

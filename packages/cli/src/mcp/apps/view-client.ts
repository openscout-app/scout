/**
 * The unified Scout View card (`ui://scout/view.html`), shown by `view`.
 *
 * Uses Scout's shipped `ledger-css.ts` (`l-*`) 30px rows and `card-css.ts`
 * tokens (`--c-warn`, `--c-muted`) layered with `view-css.ts` (`v-*`):
 * - Frameless 80px left-rail groups with hairline dividers scoped to content
 * - Open `Your call` row on a warm ground that sends the specific option chosen
 * - In-place DOM state toggles (`l-open` / `data-open`) to keep fold motion and focus
 * - Quiet bottom caption for zero-token preset switching and refresh
 */
import type { ScoutViewBlockPayload, ScoutViewPayload, ScoutViewPreset } from "@openscout/protocol";
import type { CallToolResult, ToolInput } from "./host-bridge.ts";
import { Card, ROW_CAP, age, empty, esc, noRuntime, resultText, runtimeUnavailable, skeleton } from "./card.ts";
import { CHEV, coin, type CoinMark } from "./coin.ts";
import {
  createPermissionCardController,
  permissionInboxPath,
  renderStandardDecisionCard,
  type DecisionCardRecord,
} from "./permission-card.ts";
import { scoutMark } from "./ui-kit.ts";
import { openCardLink } from "./work-link.ts";

const PRESETS: readonly [ScoutViewPreset, string][] = [
  ["overview", "Overview"],
  ["board", "Board"],
  ["radar", "Radar"],
  ["inbox", "Inbox"],
];

let payload: ScoutViewPayload | null = null;
let lastArgs: Record<string, unknown> = {};
let busy = false;
let switching = false;
let failure: { text: string; down: boolean } | null = null;
let openKey: string | null = null;
const peekCache = new Map<string, { loading?: boolean; goal?: string | null; latest?: string | null; summary: string }>();

const card = new Card("View", draw);
const permCtrl = createPermissionCardController(card, {
  render: () => paintKeepingFocus(),
  onDecided: () => void reload(lastArgs),
});

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function groupHtml(label: string, body: string, count?: number): string {
  const cnt = typeof count === "number" ? `<b>${count}</b>` : "";
  return `<div class="v-group"><div class="v-rail"><span>${esc(label)}</span>${cnt}</div><ul>${body}</ul></div>`;
}

function isWaitingOnOperator(text: string | null): boolean {
  if (!text) return false;
  return /\b(your|operator|approval|permission|answer|decision)\b/i.test(text);
}

function renderAttention(block: ScoutViewBlockPayload): string {
  const data = asRecord(block.data);
  const parts: string[] = [];
  if (typeof data.needsYou === "number" && data.needsYou > 0) parts.push(`<span><b>${data.needsYou}</b> waiting</span>`);
  if (typeof data.working === "number" && data.working > 0) parts.push(`<span><b>${data.working}</b> working</span>`);
  if (typeof data.decisions === "number" && data.decisions > 0) parts.push(`<span><b>${data.decisions}</b> open decision${data.decisions === 1 ? "" : "s"}</span>`);
  if (!parts.length) return "";
  return groupHtml("Now", `<div class="v-strip">${parts.join("")}</div>`);
}

function renderBoard(block: ScoutViewBlockPayload): string {
  const data = asRecord(block.data);
  const cards = asArray<Record<string, unknown>>(data.cards);
  const visible = cards.slice(0, ROW_CAP);
  if (!visible.length) return groupHtml(block.title, `<div class="v-empty">Nothing matching on the board.</div>`, 0);

  const items = visible.map((c) => {
    const workId = str(c.workId) ?? "task";
    const key = `board:${workId}`;
    const isOpen = openKey === key;
    const claim = asRecord(c.claim);
    const holder = str(claim.claimantName) ?? str(claim.claimantId) ?? str(c.ownerName) ?? str(c.ownerId);
    const harness = str(claim.claimantHarness) ?? str(c.ownerHarness) ?? str(asRecord(c.activeFlight).harness);
    const waiting = str(c.waitingOn);
    const yours = isWaitingOnOperator(waiting);
    const col = str(c.column);
    const stateClass = yours ? "m-waiting" : holder || c.activeFlight ? "m-working" : "";
    const mark: CoinMark = yours ? "waiting" : holder || c.activeFlight ? "working" : "idle";
    const icon = harness ? coin({ harness, name: holder ?? workId, mark }) : `<i class="v-none" aria-hidden="true"></i>`;
    const nowHtml = waiting
      ? `<span class="l-now">${yours ? `<span class="l-part"><i class="l-wait"></i><span>${esc(waiting)}</span></span>` : `<span class="l-quiet">${esc(waiting)}</span>`}</span>`
      : col
        ? `<span class="l-now"><span class="l-quiet">${esc(col)}</span></span>`
        : "";
    const detail = `<div class="l-detail"><div class="l-lists"><div><h4>Details</h4><ul>`
      + `<li><span>Status</span><span>${esc(col ?? str(c.state) ?? "open")}</span></li>`
      + `<li><span>Lead</span><span>${esc(holder ?? "Unclaimed")}</span></li>`
      + `</ul></div></div>${str(c.summary) ? `<p>${esc(str(c.summary)!)}</p>` : ""}</div>`;
    return `<li class="l-item ${stateClass}${isOpen ? " l-open" : ""}" data-item="${esc(key)}">`
      + `<button type="button" class="l-row" data-toggle="${esc(key)}" aria-expanded="${isOpen}">`
      + `${icon}<span class="l-t"><span>${esc(str(c.title) ?? workId)}</span></span>`
      + `${nowHtml}<time>${esc(age(typeof c.updatedAt === "number" ? c.updatedAt : undefined))}</time>${CHEV}`
      + `</button>`
      + `<div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div>`
      + `</li>`;
  }).join("");

  return groupHtml(block.title, items, cards.length);
}

function renderSessions(block: ScoutViewBlockPayload): string {
  const data = asRecord(block.data);
  const sessions = asArray<Record<string, unknown>>(data.sessions);
  const visible = sessions.slice(0, ROW_CAP);
  if (!visible.length) return groupHtml(block.title, `<div class="v-empty">No active sessions.</div>`, 0);

  const items = visible.map((sess) => {
    const identity = asRecord(sess.identity);
    const activity = asRecord(sess.activity);
    const ref = str(identity.nativeSessionId) ?? str(sess.ref) ?? str(sess.id) ?? "session";
    const key = `session:${ref}`;
    const isOpen = openKey === key;
    const harness = str(identity.harness) ?? str(sess.harness);
    const state = str(activity.state) ?? str(sess.state) ?? "idle";
    const yours = state === "waiting_for_approval" || isWaitingOnOperator(str(sess.approval));
    const working = state === "working";
    const stateClass = yours ? "m-waiting" : working ? "m-working" : "";
    const mark: CoinMark = yours ? "waiting" : working ? "working" : "idle";
    const host = str(sess.host);
    const nowText = str(sess.approval) ?? host;
    const nowHtml = nowText
      ? `<span class="l-now">${yours ? `<span class="l-part"><i class="l-wait"></i><span>${esc(nowText)}</span></span>` : `<span class="l-quiet">${esc(nowText)}</span>`}</span>`
      : "";
    const peek = peekCache.get(ref);
    const detail = `<div class="l-detail">${
      peek?.loading
        ? `<p>Loading session brief…</p>`
        : `<div class="l-lists"><div><h4>Session</h4><ul>`
          + (peek?.goal ? `<li><span>Goal</span><span>${esc(peek.goal)}</span></li>` : "")
          + (str(sess.repoName) ? `<li><span>Repo</span><span>${esc(str(sess.repoName)!)}</span></li>` : "")
          + `</ul></div></div><p>${esc(peek?.latest ?? peek?.summary ?? str(sess.headline) ?? "No recent summary.")}</p>`
    }</div>`;
    return `<li class="l-item ${stateClass}${isOpen ? " l-open" : ""}" data-item="${esc(key)}">`
      + `<button type="button" class="l-row" data-toggle="${esc(key)}" aria-expanded="${isOpen}">`
      + `${coin({ harness, name: str(sess.title) ?? ref, mark })}<span class="l-t"><span>${esc(str(sess.title) ?? str(sess.headline) ?? ref)}</span></span>`
      + `${nowHtml}<time>${esc(age(typeof activity.lastActivityAt === "number" ? activity.lastActivityAt : undefined))}</time>${CHEV}`
      + `</button>`
      + `<div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div>`
      + `</li>`;
  }).join("");

  return groupHtml(block.title, items, sessions.length);
}

function currentDecisionRecords(): DecisionCardRecord[] {
  if (!payload) return [];
  const out: DecisionCardRecord[] = [];
  for (const block of payload.blocks) {
    if (block.type !== "decision-card") continue;
    const data = asRecord(block.data);
    for (const item of asArray<Record<string, unknown>>(data.decisions)) {
      if (typeof item.id === "string") out.push(item as unknown as DecisionCardRecord);
    }
  }
  return out;
}

function renderDecisions(block: ScoutViewBlockPayload): string {
  const data = asRecord(block.data);
  const decisions = asArray<Record<string, unknown>>(data.decisions);
  const first = decisions[0] as unknown as DecisionCardRecord | undefined;
  if (!first || typeof first.id !== "string") return "";
  const openUrl = card.page(permissionInboxPath(first));
  const cardHtml = renderStandardDecisionCard(first, {
    expanded: permCtrl.expandedIds.has(first.id),
    status: permCtrl.statusById.get(first.id) ?? null,
    canMessage: card.can("message"),
    canTools: card.can("tools"),
    openUrl: card.linkable(openUrl) ? openUrl : null,
    embedOrigin: card.web,
  });
  return groupHtml("Your call", `<li class="l-item" style="padding:3px var(--l-pad)">${cardHtml}</li>`, decisions.length);
}

function renderMessages(block: ScoutViewBlockPayload): string {
  const data = asRecord(block.data);
  const messages = asArray<Record<string, unknown>>(data.messages ?? data.items);
  const visible = messages.slice(0, ROW_CAP);
  if (!visible.length) return groupHtml(block.title, `<div class="v-empty">Inbox is quiet.</div>`, 0);

  const items = visible.map((m, idx) => {
    const key = `msg:${str(m.id) ?? idx}`;
    const isOpen = openKey === key;
    const sender = str(m.actorId) ?? str(m.senderId) ?? "agent";
    const channel = str(m.channel);
    const bodyText = str(m.body) ?? str(m.summary) ?? str(m.title) ?? "Message";
    const detail = `<div class="l-detail"><p>${esc(bodyText)}</p>${channel ? `<footer><span class="l-who">#${esc(channel)}</span></footer>` : ""}</div>`;
    return `<li class="l-item${isOpen ? " l-open" : ""}" data-item="${esc(key)}">`
      + `<button type="button" class="l-row" data-toggle="${esc(key)}" aria-expanded="${isOpen}">`
      + `${coin({ harness: "channel", name: sender, mark: "idle" })}<span class="l-t"><span>${esc(bodyText)}</span></span>`
      + `<span class="l-now"><span class="l-quiet">${esc(sender)}</span></span>`
      + `<time>${esc(age(typeof m.createdAt === "number" ? m.createdAt : undefined))}</time>${CHEV}`
      + `</button>`
      + `<div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div>`
      + `</li>`;
  }).join("");

  return groupHtml(block.title, items, messages.length);
}

function renderFallback(block: ScoutViewBlockPayload): string {
  const lines = block.summary.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, ROW_CAP);
  if (!lines.length) return groupHtml(block.title, `<div class="v-empty">Nothing recorded.</div>`);
  const items = lines.map((line) => `<div class="v-empty" style="color:var(--c-ink)">${esc(line.replace(/^[-*]\s*/, ""))}</div>`).join("");
  return groupHtml(block.title, items);
}

function renderBlock(block: ScoutViewBlockPayload): string {
  switch (block.type) {
    case "attention-strip": return renderAttention(block);
    case "board-list": return renderBoard(block);
    case "session-list": return renderSessions(block);
    case "decision-card": return renderDecisions(block);
    case "messages-list": return renderMessages(block);
    default: return renderFallback(block);
  }
}

function draw(): string {
  if (!payload && !failure) return `<section class="ledger">${skeleton(3)}</section>`;
  if (failure && !payload) {
    return `<section class="ledger">${failure.down ? noRuntime(card, "Scout") : empty("Could not load view.", failure.text)}</section>`;
  }

  const current = payload!;
  const sections = current.blocks.map(renderBlock).filter(Boolean).join("") || `<div class="v-empty">Everything is quiet.</div>`;
  const presetName = current.preset ? (PRESETS.find(([id]) => id === current.preset)?.[1] ?? current.title) : current.title;

  const switcher = switching && card.can("tools")
    ? `<span class="v-tabs" role="group" aria-label="Switch view">${PRESETS.map(([id, label]) =>
      `<button type="button" class="l-link${current.preset === id ? " l-main" : ""}" data-preset="${id}" aria-pressed="${current.preset === id}"${busy ? " disabled" : ""}>${esc(label)}</button>`
    ).join("")}</span>`
    : `<button type="button" class="l-link" data-switch="1">${esc(presetName)}${card.can("tools") ? " ▾" : ""}</button>`;

  const caption = `<footer class="v-cap"><div>${scoutMark()}${switcher}<span class="v-cap-right">`
    + (card.can("tools") ? `<button type="button" class="l-link" data-refresh="1"${busy ? " disabled" : ""}>${busy ? "Updating…" : "Refresh"}</button>` : "")
    + `<button type="button" class="l-link" data-open="/work">Open Scout</button>`
    + `</span></div></footer>`;

  return `<section class="ledger">${sections}${caption}</section>`;
}

function paintKeepingFocus(): void {
  const active = document.activeElement as HTMLElement | null;
  const key = active?.dataset?.toggle ?? active?.dataset?.preset ?? active?.dataset?.switch ?? active?.dataset?.refresh ?? null;
  const attr = active?.dataset?.toggle ? "data-toggle"
    : active?.dataset?.preset ? "data-preset"
    : active?.dataset?.switch ? "data-switch"
    : active?.dataset?.refresh ? "data-refresh" : null;
  card.render();
  permCtrl.syncEmbeds(document);
  if (attr && key) {
    document.querySelector<HTMLElement>(`[${attr}="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }
}

function accept(result: CallToolResult): void {
  busy = false;
  const sc = result.structuredContent as Partial<ScoutViewPayload> | undefined;
  if (!result.isError && sc?.schema === "scout.view/v1" && Array.isArray(sc.blocks)) {
    payload = sc as ScoutViewPayload;
    failure = null;
  } else {
    const text = resultText(result, 240) || "View unavailable.";
    failure = { text, down: runtimeUnavailable(result) };
  }
  paintKeepingFocus();
}

async function reload(args: Record<string, unknown>): Promise<void> {
  if (!card.can("tools") || busy) return;
  busy = true;
  lastArgs = args;
  paintKeepingFocus();
  try {
    accept(await card.call({ name: "scout_view_snapshot", arguments: args }));
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    busy = false;
    failure = { text, down: runtimeUnavailable({ isError: true, content: [{ type: "text", text }] }) };
    paintKeepingFocus();
  }
}

/** Toggle open/closed state directly on the existing DOM nodes to preserve fold motion and focus. */
function applyOpenKey(next: string | null): void {
  const prev = openKey;
  openKey = next;
  for (const key of [prev, next]) {
    if (!key) continue;
    const expanded = key === next;
    const item = document.querySelector<HTMLElement>(`[data-item="${CSS.escape(key)}"]`);
    const btn = document.querySelector<HTMLElement>(`[data-toggle="${CSS.escape(key)}"]`);
    const fold = document.querySelector<HTMLElement>(`[data-fold="${CSS.escape(key)}"]`);
    item?.classList.toggle("l-open", expanded);
    btn?.setAttribute("aria-expanded", String(expanded));
    if (fold) fold.toggleAttribute("data-open", expanded);
  }
}

async function toggleRow(key: string): Promise<void> {
  const next = openKey === key ? null : key;
  applyOpenKey(next);
  if (next && next.startsWith("session:") && card.can("tools")) {
    const ref = next.slice("session:".length);
    if (!peekCache.has(ref)) {
      peekCache.set(ref, { loading: true, summary: "" });
      paintKeepingFocus();
      try {
        const res = await card.call({ name: "scout_session_peek", arguments: { ref } });
        const sc = asRecord(res.structuredContent);
        peekCache.set(ref, {
          goal: str(sc.goal),
          latest: str(sc.lastTurn) ?? str(sc.headline),
          summary: resultText(res, 220) || "No summary.",
        });
      } catch {
        peekCache.set(ref, { summary: "Could not load session brief." });
      }
      paintKeepingFocus();
    }
  }
}

document.addEventListener("click", (event) => {
  if (permCtrl.handleClick(event.target as HTMLElement | null, currentDecisionRecords())) return;
  const el = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-preset],[data-switch],[data-refresh],[data-open],[data-toggle],[data-choose]");
  if (!el) return;
  if (el.dataset.switch) {
    switching = !switching;
    paintKeepingFocus();
  } else if (el.dataset.preset) {
    switching = false;
    openKey = null;
    void reload({ preset: el.dataset.preset as ScoutViewPreset });
  } else if (el.dataset.refresh) {
    void reload(lastArgs);
  } else if (el.dataset.open) {
    void openCardLink(card, el.dataset.open);
  } else if (el.dataset.toggle) {
    void toggleRow(el.dataset.toggle);
  } else if (el.dataset.choose && card.can("message")) {
    const question = el.dataset.question ? ` (${el.dataset.question})` : "";
    void card.say(`Choose "${el.dataset.choose}"${question}`);
  }
});

card.start({
  input: ({ arguments: args }: ToolInput) => {
    if (args && typeof args === "object") lastArgs = { ...(args as Record<string, unknown>) };
  },
  result: (result) => accept(result),
});

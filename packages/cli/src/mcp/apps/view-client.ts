/**
 * The unified Scout View card (`ui://scout/view.html`), shown by `view`.
 *
 * Uses Scout's shipped `ledger-css.ts` (`l-*`) 30px rows, `card-css.ts`
 * tokens, `permission-card.ts` standard permission cards, and `view-css.ts`
 * (`v-*`) with full lifecycle parity:
 * - Active/recent asks (`asks-list`) with live tail events, Cancel, and Review permission
 * - Board cards with lease countdown, reviewPending, activeFlight, unmetNeeds, and Claim
 * - Local + fleet Radar sessions with approval/blockers, recentActions peek, and Review permission
 * - Standard 2–6 choice permission & decision cards with progressive `/embed/permission`
 * - Visibility-aware silent live polling (4s when active/waiting, 15s calm, paused when hidden)
 */
import type { ScoutViewBlockPayload, ScoutViewPayload, ScoutViewPreset } from "@openscout/protocol";
import type { CallToolResult, ToolInput } from "./host-bridge.ts";
import { briefActionRows } from "./brief-actions.ts";
import { Card, ROW_CAP, age, empty, esc, noRuntime, resultText, runtimeUnavailable, skeleton } from "./card.ts";
import { CHEV, coin, type CoinMark } from "./coin.ts";
import {
  createPermissionCardController,
  isOpenDecisionRecord,
  permissionInboxPath,
  renderStandardDecisionCard,
  type DecisionCardRecord,
} from "./permission-card.ts";
import { reviewPermission } from "./permission-review.ts";
import { createLiveSync } from "./live-sync.ts";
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
const noticeByKey = new Map<string, string>();
const peekCache = new Map<string, { loading?: boolean; goal?: string | null; latest?: string | null; blockers?: string[]; actions?: ReturnType<typeof briefActionRows>; summary: string }>();
const tailCache = new Map<string, { loading?: boolean; events: Array<{ label: string; at?: number }> }>();

const card = new Card("View", draw);
const permCtrl = createPermissionCardController(card, {
  render: () => paintKeepingFocus(),
  onDecided: () => void reload(lastArgs, { silent: true }),
});

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const asArray = <T = Record<string, unknown>>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function groupHtml(label: string, body: string, count?: number): string {
  const cnt = typeof count === "number" ? `<b>${count}</b>` : "";
  return `<div class="v-group"><div class="v-rail"><span>${esc(label)}</span>${cnt}</div><ul>${body}</ul></div>`;
}

const isWaitingOnOperator = (text: string | null): boolean => Boolean(text && /\b(your|operator|approval|permission|answer|decision)\b/i.test(text));

function renderAttention(block: ScoutViewBlockPayload): string {
  const d = asRecord(block.data);
  const parts = [
    typeof d.needsYou === "number" && d.needsYou > 0 ? `<span><b>${d.needsYou}</b> waiting</span>` : "",
    typeof d.working === "number" && d.working > 0 ? `<span><b>${d.working}</b> working</span>` : "",
    typeof d.decisions === "number" && d.decisions > 0 ? `<span><b>${d.decisions}</b> open decision${d.decisions === 1 ? "" : "s"}</span>` : "",
  ].filter(Boolean);
  return parts.length ? groupHtml("Now", `<div class="v-strip">${parts.join("")}</div>`) : "";
}

function renderAsks(block: ScoutViewBlockPayload): string {
  const flights = asArray<Record<string, unknown>>(asRecord(block.data).flights);
  const visible = flights.slice(0, ROW_CAP);
  if (!visible.length) return "";
  const items = visible.map((f) => {
    const id = str(f.id) ?? "ask";
    const key = `ask:${id}`;
    const isOpen = openKey === key;
    const phase = str(f.phase) ?? (f.terminal ? "completed" : "running");
    const active = f.terminal !== true;
    const waiting = phase === "waiting";
    const failed = phase === "failed";
    const mark: CoinMark = waiting ? "waiting" : failed ? "failed" : active ? "working" : "done";
    const stateClass = waiting ? "m-waiting" : active ? "m-working" : "";
    const agent = str(f.targetAgentId)?.replace(/\.[^.]+$/, "") ?? null;
    const tail = tailCache.get(id);
    const notice = noticeByKey.get(key);
    const workUrl = str(f.workUrl) ?? str(f.followUrl);
    const eventsHtml = tail?.loading && !tail.events.length
      ? `<p>Loading recent activity…</p>`
      : tail?.events.length
        ? `<div class="l-lists"><div><h4>Recent activity</h4><ul>${tail.events.slice(-4).map((e) => `<li><span>${esc(age(e.at))}</span><span>${esc(e.label)}</span></li>`).join("")}</ul></div></div>`
        : "";
    const acts = [
      waiting && card.can("tools") ? `<button type="button" class="v-btn" data-main="1" data-review-flight="${esc(id)}">Review permission</button>` : "",
      f.canCancel === true && active && card.can("tools") ? `<button type="button" class="v-btn" data-cancel-flight="${esc(id)}">Cancel</button>` : "",
      workUrl ? `<button type="button" class="l-link" data-open="${esc(workUrl)}">Open work</button>` : "",
    ].filter(Boolean).join("");
    const detail = `<div class="l-detail">${str(f.summary ?? f.prompt) ? `<p>${esc(str(f.summary ?? f.prompt)!)}</p>` : ""}${eventsHtml}${acts ? `<div class="v-opts">${acts}</div>` : ""}${notice ? `<p>${esc(notice)}</p>` : ""}</div>`;
    const nowHtml = waiting
      ? `<span class="l-now"><span class="l-part"><i class="l-wait"></i><span>waiting</span></span></span>`
      : `<span class="l-now"><span class="l-quiet">${esc([agent, phase !== "completed" ? phase : str(f.harness)].filter(Boolean).join(" · "))}</span></span>`;
    return `<li class="l-item ${stateClass}${isOpen ? " l-open" : ""}" data-item="${esc(key)}">`
      + `<button type="button" class="l-row" data-toggle="${esc(key)}" aria-expanded="${isOpen}">`
      + `${coin({ harness: str(f.harness), name: str(f.title) ?? id, mark })}<span class="l-t"><span>${esc(str(f.title) ?? str(f.prompt) ?? id)}</span></span>`
      + `${nowHtml}<time>${esc(age(typeof f.completedAt === "number" ? f.completedAt : typeof f.startedAt === "number" ? f.startedAt : undefined))}</time>${CHEV}`
      + `</button><div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div></li>`;
  }).join("");
  return groupHtml(block.title, items, flights.length);
}

function renderBoard(block: ScoutViewBlockPayload): string {
  const cards = asArray<Record<string, unknown>>(asRecord(block.data).cards);
  const visible = cards.slice(0, ROW_CAP);
  if (!visible.length) return groupHtml(block.title, `<div class="v-empty">Nothing matching on the board.</div>`, 0);
  const items = visible.map((c) => {
    const workId = str(c.workId) ?? "task";
    const key = `board:${workId}`;
    const isOpen = openKey === key;
    const claim = asRecord(c.claim);
    const flight = asRecord(c.activeFlight);
    const holder = str(claim.claimantName) ?? str(claim.claimantId) ?? str(c.ownerName) ?? str(c.ownerId);
    const leaseLeft = typeof claim.leaseExpiresAt === "number" ? Math.ceil((claim.leaseExpiresAt - Date.now()) / 60_000) : 0;
    const unmet = asArray(asRecord(c.swarm).unmetNeeds).length;
    const harness = str(claim.claimantHarness) ?? str(c.ownerHarness) ?? str(flight.harness);
    const waiting = str(c.waitingOn);
    const yours = isWaitingOnOperator(waiting);
    const col = str(c.column);
    const stateClass = yours ? "m-waiting" : holder || c.activeFlight ? "m-working" : "";
    const mark: CoinMark = yours ? "waiting" : holder || c.activeFlight ? "working" : "idle";
    const icon = harness ? coin({ harness, name: holder ?? workId, mark }) : `<i class="v-none" aria-hidden="true"></i>`;
    const nowText = waiting ?? [col, leaseLeft > 0 ? `${leaseLeft}m left` : null, c.reviewPending ? "review" : null].filter(Boolean).join(" · ");
    const nowHtml = nowText ? `<span class="l-now">${yours ? `<span class="l-part"><i class="l-wait"></i><span>${esc(nowText)}</span></span>` : `<span class="l-quiet">${esc(nowText)}</span>`}</span>` : "";
    const url = str(c.url);
    const acts = [
      !holder && col === "ready" && card.can("message") ? `<button type="button" class="v-btn" data-main="1" data-claim-work="${esc(workId)}">Claim for 15m</button>` : "",
      url ? `<button type="button" class="l-link" data-open="${esc(url)}">Open task</button>` : "",
    ].filter(Boolean).join("");
    const detail = `<div class="l-detail"><div class="l-lists"><div><h4>Details</h4><ul>`
      + `<li><span>Status</span><span>${esc(col ?? str(c.state) ?? "open")}</span></li>`
      + `<li><span>Lead</span><span>${esc(holder ? `${holder}${leaseLeft > 0 ? ` (${leaseLeft}m left)` : ""}` : "Unclaimed")}</span></li>`
      + (waiting ? `<li><span>Waiting</span><span>${esc(waiting)}</span></li>` : "")
      + (unmet ? `<li><span>Needs</span><span>${unmet} earlier task${unmet === 1 ? "" : "s"}</span></li>` : "")
      + (str(flight.state) ? `<li><span>Run</span><span>${esc([str(flight.harness), str(flight.state)].filter(Boolean).join(" · "))}</span></li>` : "")
      + `</ul></div></div>${str(c.summary) ? `<p>${esc(str(c.summary)!)}</p>` : ""}${acts ? `<div class="v-opts">${acts}</div>` : ""}</div>`;
    return `<li class="l-item ${stateClass}${isOpen ? " l-open" : ""}" data-item="${esc(key)}">`
      + `<button type="button" class="l-row" data-toggle="${esc(key)}" aria-expanded="${isOpen}">`
      + `${icon}<span class="l-t"><span>${esc(str(c.title) ?? workId)}</span></span>`
      + `${nowHtml}<time>${esc(age(typeof c.updatedAt === "number" ? c.updatedAt : undefined))}</time>${CHEV}`
      + `</button><div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div></li>`;
  }).join("");
  return groupHtml(block.title, items, cards.length);
}

function renderSessions(block: ScoutViewBlockPayload): string {
  const data = asRecord(block.data);
  const sessions = asArray<Record<string, unknown>>(data.sessions);
  const visible = sessions.slice(0, ROW_CAP);
  if (!visible.length) return groupHtml(block.title, `<div class="v-empty">No active sessions.</div>`, 0);
  const items = visible.map((sess) => {
    const idObj = asRecord(sess.identity);
    const activity = asRecord(sess.activity);
    const nativeId = str(idObj.nativeSessionId);
    const node = str(idObj.nodeId) ?? str(data.nodeId);
    const harness = str(idObj.harness) ?? str(sess.harness);
    const ref = node && harness && nativeId ? `${node}/${harness}/${nativeId}` : nativeId ?? str(sess.ref) ?? str(sess.id) ?? "session";
    const key = `session:${ref}`;
    const isOpen = openKey === key;
    const state = str(activity.state) ?? str(sess.state) ?? "idle";
    const approval = str(sess.approval);
    const yours = state === "waiting_for_approval" || isWaitingOnOperator(approval);
    const working = state === "working";
    const stateClass = yours ? "m-waiting" : working ? "m-working" : "";
    const mark: CoinMark = yours ? "waiting" : working ? "working" : "idle";
    const host = str(sess.host);
    const nowText = approval ?? host;
    const nowHtml = nowText ? `<span class="l-now">${yours ? `<span class="l-part"><i class="l-wait"></i><span>${esc(nowText)}</span></span>` : `<span class="l-quiet">${esc(nowText)}</span>`}</span>` : "";
    const peek = peekCache.get(ref);
    const notice = noticeByKey.get(key);
    const blockers = peek?.blockers?.length ? peek.blockers : asArray<string>(sess.blockers).filter((b) => typeof b === "string");
    const actsHtml = peek?.actions?.length
      ? `<div class="l-lists"><div><h4>Recent</h4><ul>${peek.actions.slice(0, 4).map((a) => `<li><span>${esc(a.tool || a.kind)}</span><span>${esc(a.text)}</span></li>`).join("")}</ul></div></div>`
      : "";
    const reviewBtn = yours && nativeId && card.can("tools")
      ? `<div class="v-opts"><button type="button" class="v-btn" data-main="1" data-review-session="${esc(nativeId)}" data-review-key="${esc(key)}">Review permission</button></div>`
      : "";
    const detail = `<div class="l-detail">${
      peek?.loading
        ? `<p>Loading session brief…</p>`
        : `<div class="l-lists"><div><h4>Session</h4><ul>`
          + (peek?.goal ? `<li><span>Goal</span><span>${esc(peek.goal)}</span></li>` : "")
          + (str(sess.repoName) ? `<li><span>Repo</span><span>${esc([str(sess.repoName), str(sess.branch)].filter(Boolean).join(" · "))}</span></li>` : "")
          + (approval ? `<li><span>Waiting</span><span>${esc(approval)}</span></li>` : "")
          + (blockers.length ? `<li><span>Blocked</span><span>${esc(blockers.join("; "))}</span></li>` : "")
          + `</ul></div></div><p>${esc(peek?.latest ?? peek?.summary ?? str(sess.headline) ?? "No recent summary.")}</p>${actsHtml}${reviewBtn}${notice ? `<p>${esc(notice)}</p>` : ""}`
    }</div>`;
    return `<li class="l-item ${stateClass}${isOpen ? " l-open" : ""}" data-item="${esc(key)}">`
      + `<button type="button" class="l-row" data-toggle="${esc(key)}" aria-expanded="${isOpen}">`
      + `${coin({ harness, name: str(sess.title) ?? ref, mark })}<span class="l-t"><span>${esc(str(sess.title) ?? str(sess.headline) ?? ref)}</span></span>`
      + `${nowHtml}<time>${esc(age(typeof activity.lastActivityAt === "number" ? activity.lastActivityAt : undefined))}</time>${CHEV}`
      + `</button><div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div></li>`;
  }).join("");
  return groupHtml(block.title, items, sessions.length);
}

function currentDecisionRecords(): DecisionCardRecord[] {
  if (!payload) return [];
  const out: DecisionCardRecord[] = [];
  for (const block of payload.blocks) {
    if (block.type !== "decision-card") continue;
    for (const item of asArray<Record<string, unknown>>(asRecord(block.data).decisions)) {
      if (typeof item.id === "string") out.push(item as unknown as DecisionCardRecord);
    }
  }
  return out;
}

function renderDecisions(block: ScoutViewBlockPayload): string {
  const decisions = asArray<Record<string, unknown>>(asRecord(block.data).decisions);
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
      + `</button><div class="v-fold" data-fold="${esc(key)}"${isOpen ? " data-open" : ""}><div>${detail}</div></div></li>`;
  }).join("");
  return groupHtml(block.title, items, messages.length);
}

function renderFallback(block: ScoutViewBlockPayload): string {
  const lines = block.summary.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, ROW_CAP);
  if (!lines.length) return groupHtml(block.title, `<div class="v-empty">Nothing recorded.</div>`);
  return groupHtml(block.title, lines.map((line) => `<div class="v-empty" style="color:var(--c-ink)">${esc(line.replace(/^[-*]\s*/, ""))}</div>`).join(""));
}

function renderBlock(block: ScoutViewBlockPayload): string {
  switch (block.type) {
    case "attention-strip": return renderAttention(block);
    case "asks-list": return renderAsks(block);
    case "board-list": return renderBoard(block);
    case "session-list": return renderSessions(block);
    case "decision-card": return renderDecisions(block);
    case "messages-list": return renderMessages(block);
    default: return renderFallback(block);
  }
}

function hasActiveLifecycle(): boolean {
  if (!payload) return false;
  for (const b of payload.blocks) {
    const d = asRecord(b.data);
    if (b.type === "attention-strip" && ((Number(d.working) || 0) > 0 || (Number(d.needsYou) || 0) > 0 || (Number(d.decisions) || 0) > 0)) return true;
    if (b.type === "asks-list" && asArray<Record<string, unknown>>(d.flights).some((f) => f.terminal !== true)) return true;
    if (b.type === "decision-card" && asArray<DecisionCardRecord>(d.decisions).some(isOpenDecisionRecord)) return true;
    if (b.type === "session-list" && asArray<Record<string, unknown>>(d.sessions).some((s) => {
      const st = str(asRecord(s.activity).state) ?? str(s.state);
      return st === "working" || st === "waiting_for_approval" || Boolean(str(s.approval));
    })) return true;
  }
  return false;
}

const liveSync = createLiveSync(card, {
  shouldPause: () => switching,
  fallbackDelayMs: () => (hasActiveLifecycle() ? 8_000 : 20_000),
  onDirty: async () => {
    if (!busy && !switching) await reload(lastArgs, { silent: true });
  },
  onFallbackTick: async () => {
    if (!busy && !switching) await reload(lastArgs, { silent: true });
  },
});

function schedulePoll(): void {
  if (document.hidden || !card.can("tools") || switching) liveSync.pause();
  else liveSync.start();
}

function draw(): string {
  if (!payload && !failure) return `<section class="ledger">${skeleton(3)}</section>`;
  if (failure && !payload) return `<section class="ledger">${failure.down ? noRuntime(card, "Scout") : empty("Could not load view.", failure.text)}</section>`;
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
    + `<button type="button" class="l-link" data-open="/work">Open Scout</button></span></div></footer>`;
  return `<section class="ledger">${sections}${caption}</section>`;
}

function paintKeepingFocus(): void {
  const active = document.activeElement as HTMLElement | null;
  const key = active?.dataset?.toggle ?? active?.dataset?.preset ?? active?.dataset?.switch ?? active?.dataset?.refresh ?? null;
  const attr = active?.dataset?.toggle ? "data-toggle" : active?.dataset?.preset ? "data-preset" : active?.dataset?.switch ? "data-switch" : active?.dataset?.refresh ? "data-refresh" : null;
  card.render();
  permCtrl.syncEmbeds(document);
  if (attr && key) document.querySelector<HTMLElement>(`[${attr}="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

function accept(result: CallToolResult): void {
  busy = false;
  const sc = result.structuredContent as Partial<ScoutViewPayload> | undefined;
  if (!result.isError && sc?.schema === "scout.view/v1" && Array.isArray(sc.blocks)) {
    payload = sc as ScoutViewPayload;
    failure = null;
  } else if (!payload) {
    const text = resultText(result, 240) || "View unavailable.";
    failure = { text, down: runtimeUnavailable(result) };
  }
  paintKeepingFocus();
  schedulePoll();
}

async function reload(args: Record<string, unknown>, options?: { silent?: boolean }): Promise<void> {
  if (!card.can("tools") || busy) return;
  busy = true;
  lastArgs = args;
  if (!options?.silent) paintKeepingFocus();
  try {
    accept(await card.call({ name: "scout_view_snapshot", arguments: args }));
  } catch (error) {
    busy = false;
    if (!options?.silent) {
      const text = error instanceof Error ? error.message : String(error);
      failure = { text, down: runtimeUnavailable({ isError: true, content: [{ type: "text", text }] }) };
      paintKeepingFocus();
    }
    schedulePoll();
  }
}

function applyOpenKey(next: string | null): void {
  const prev = openKey;
  openKey = next;
  for (const key of [prev, next]) {
    if (!key) continue;
    const expanded = key === next;
    document.querySelector<HTMLElement>(`[data-item="${CSS.escape(key)}"]`)?.classList.toggle("l-open", expanded);
    document.querySelector<HTMLElement>(`[data-toggle="${CSS.escape(key)}"]`)?.setAttribute("aria-expanded", String(expanded));
    document.querySelector<HTMLElement>(`[data-fold="${CSS.escape(key)}"]`)?.toggleAttribute("data-open", expanded);
  }
}

async function toggleRow(key: string): Promise<void> {
  const next = openKey === key ? null : key;
  applyOpenKey(next);
  if (!next || !card.can("tools")) return;
  if (next.startsWith("session:")) {
    const ref = next.slice("session:".length);
    if (!peekCache.has(ref)) {
      peekCache.set(ref, { loading: true, summary: "" });
      paintKeepingFocus();
      try {
        const res = await card.call({ name: "scout_session_peek", arguments: { ref } });
        const sc = asRecord(res.structuredContent);
        const brief = asRecord(sc.brief ?? sc);
        peekCache.set(ref, {
          goal: str(brief.goal),
          latest: str(brief.latestIntent) ?? str(brief.lastTurn) ?? str(brief.headline),
          blockers: asArray<string>(brief.blockers).filter((b) => typeof b === "string"),
          actions: briefActionRows(asArray(brief.recentActions)),
          summary: resultText(res, 220) || "No summary.",
        });
      } catch {
        peekCache.set(ref, { summary: "Could not load session brief." });
      }
      paintKeepingFocus();
    }
  } else if (next.startsWith("ask:")) {
    const flightId = next.slice("ask:".length);
    if (!tailCache.has(flightId)) {
      tailCache.set(flightId, { loading: true, events: [] });
      paintKeepingFocus();
      try {
        const res = await card.call({ name: "scout_flight_tail", arguments: { flightId, limit: 6 } });
        const events = asArray<Record<string, unknown>>(asRecord(res.structuredContent).events)
          .map((e) => ({ label: str(e.label) ?? str(e.detail) ?? str(e.text) ?? str(e.kind) ?? "Event", at: typeof e.timestamp === "number" ? e.timestamp : undefined }));
        tailCache.set(flightId, { events });
      } catch {
        tailCache.set(flightId, { events: [] });
      }
      paintKeepingFocus();
    }
  }
}

document.addEventListener("click", (event) => {
  if (permCtrl.handleClick(event.target as HTMLElement | null, currentDecisionRecords())) return;
  const el = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-preset],[data-switch],[data-refresh],[data-open],[data-toggle],[data-claim-work],[data-cancel-flight],[data-review-flight],[data-review-session]");
  if (!el) return;
  if (el.dataset.switch) {
    switching = !switching;
    paintKeepingFocus();
    schedulePoll();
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
  } else if (el.dataset.claimWork && card.can("message")) {
    void card.say(`Claim board task ${el.dataset.claimWork} for 15 minutes.`);
  } else if (el.dataset.cancelFlight && card.can("tools")) {
    const id = el.dataset.cancelFlight;
    noticeByKey.set(`ask:${id}`, "Cancelling…");
    paintKeepingFocus();
    void card.call({ name: "scout_flight_cancel", arguments: { flightId: id } }).then((res) => {
      noticeByKey.set(`ask:${id}`, res.isError ? "Could not cancel." : "Cancel requested.");
      paintKeepingFocus();
      void reload(lastArgs, { silent: true });
    });
  } else if (el.dataset.reviewFlight && card.can("tools")) {
    const id = el.dataset.reviewFlight;
    noticeByKey.set(`ask:${id}`, "Opening Scout confirmation…");
    paintKeepingFocus();
    void reviewPermission(card, { flightId: id }).then((msg) => {
      noticeByKey.set(`ask:${id}`, msg);
      paintKeepingFocus();
    });
  } else if (el.dataset.reviewSession && card.can("tools")) {
    const key = el.dataset.reviewKey ?? `session:${el.dataset.reviewSession}`;
    noticeByKey.set(key, "Opening Scout confirmation…");
    paintKeepingFocus();
    void reviewPermission(card, { sessionId: el.dataset.reviewSession }).then((msg) => {
      noticeByKey.set(key, msg);
      paintKeepingFocus();
    });
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    liveSync.pause();
  } else {
    void reload(lastArgs, { silent: true }).finally(schedulePoll);
  }
});

card.start({
  input: ({ arguments: args }: ToolInput) => {
    if (args && typeof args === "object") lastArgs = { ...(args as Record<string, unknown>) };
  },
  result: (result) => accept(result),
});

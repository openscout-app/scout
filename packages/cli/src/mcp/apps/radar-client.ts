import { radarDeliveryLabel } from "../../lib/radar-delivery.ts";
import type { ObservedSessionDelivery } from "@openscout/protocol";
import { briefActionRows } from "./brief-actions.ts";
import { Card, ROW_CAP, age, empty, esc, noRuntime, plural, resultText, runtimeUnavailable } from "./card.ts";
import { ARROW, CHEV, coin, ctrl, noteHtml, type CoinMark } from "./coin.ts";
import type { CallToolResult, ToolInput } from "./host-bridge.ts";
import { harnessKey, harnessName, scoutMark } from "./ui-kit.ts";

type Activity = { state?: string; lastActivityAt?: number | null; ageSeconds?: number | null };
type Identity = { nodeId?: string; harness?: string; nativeSessionId?: string };
type Session = {
  delivery?: ObservedSessionDelivery; identity?: Identity; host?: string; local?: boolean;
  title?: string | null; cwd?: string | null; repoName?: string | null; branch?: string | null;
  activity?: Activity; headline?: string | null; goal?: string | null; approval?: string | null;
  blockers?: string[]; agentNickname?: string | null;
};
type Brief = {
  identity?: Identity; title?: string | null; cwd?: string | null; activity?: Activity;
  workspace?: { repoName?: string | null; branch?: string | null; changedCount?: number; dirtyFiles?: string[] };
  goal?: string | null; latestIntent?: string | null; recentActions?: unknown[]; blockers?: string[];
};
type Machine = {
  host?: string; nodeName?: string | null; local?: boolean; reach?: "answering" | "no_answer";
  activity?: { working?: number; liveSessions?: number }; projects?: { total?: number }; error?: string; next?: string;
};
type Mode = "local" | "fleet" | "hosts";
type Kind = "radar" | "session" | "hosts";
type View =
  | { kind: "loading"; what: Kind }
  | { kind: "radar"; scope: string; fleet: boolean; list: Session[]; nodeId: string | null; total: number; sweep: { read?: string; open?: number } | null; gaps: string[] }
  | { kind: "session"; brief: Brief; ref: string | null; host: string | null; stale?: boolean; loading?: boolean }
  | { kind: "hosts"; machines: Machine[] }
  | { kind: "error"; what: Kind; text: string; down: boolean };

const CAP = Math.max(ROW_CAP, 6);
const SPIN = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7L13 5.8M13 2.6v3.2H9.8"/></svg>`;
let view: View = { kind: "loading", what: "radar" }, input: Record<string, unknown> = {}, mode: Mode = "local", busy = false, openKey: string | null = null, expanded = false;
const briefs = new Map<string, { loading?: boolean; data?: Brief; error?: string }>();
const card = new Card("Radar", draw);
card.onSelect = (k) => { card.selected = null; if (k) act(k); };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const cut = (v: string | null | undefined, max = 44) => { const s = (v ?? "").replace(/\s+/g, " ").trim(); return !s ? null : s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s; };
const hName = (raw?: string | null) => { const k = harnessKey(raw); return k ? harnessName(k) : str(raw); };
const isWait = (s: Session) => s.activity?.state === "waiting_for_approval" || Boolean(s.approval);
const markOf = (st?: string, wait = false): CoinMark => wait || st === "waiting_for_approval" ? "waiting" : st === "working" ? "working" : st === "errored" ? "failed" : "idle";
const ageOf = (a?: Activity) => typeof a?.lastActivityAt === "number" ? age(a.lastActivityAt) : typeof a?.ageSeconds === "number" ? age(Date.now() - a.ageSeconds * 1000) : "";
const repoOf = (repo?: string | null, cwd?: string | null) => str(repo) ?? (str(cwd)?.replace(/\/+$/u, "").split("/").pop() ?? null);
const repoAt = (repo?: string | null, br?: string | null, cwd?: string | null) => [repoOf(repo, cwd), str(br)].filter(Boolean).join(" @ ") || null;
const refOf = (id?: Identity, nodeId: string | null = null) => { const n = str(id?.nodeId) ?? nodeId; return n && str(id?.harness) && str(id?.nativeSessionId) ? `${n}/${id!.harness}/${id!.nativeSessionId}` : null; };
const keyOf = (s: Session) => s.identity?.nativeSessionId ? `${s.host ?? ""}|${s.identity.harness ?? ""}|${s.identity.nativeSessionId}` : `${s.host ?? ""}|${s.title ?? s.cwd ?? "s"}`;
const pathOf = (id?: Identity, host: string | null = null) => {
  const h = harnessKey(id?.harness) ?? str(id?.harness), n = str(id?.nativeSessionId);
  return h && n ? `${host ? `/sessions/hosts/${encodeURIComponent(host)}` : "/sessions"}/${encodeURIComponent(`session:${h}:${n}`)}` : null;
};
const firstLine = (t: string) => cut(t.split("\n").find((p) => p.trim()), 240) ?? "";
const buildTag = () => { const b = card.build; return b?.stale && b.diskVersion ? `${b.version} → ${b.diskVersion}` : b?.channel === "dev" ? `dev ${b.version}` : null; };
const bucketsOf = (v: Extract<View, { kind: "radar" }>) => {
  const need = v.list.filter(isWait), run = v.list.filter((s) => !isWait(s) && s.activity?.state === "working");
  const err = v.list.filter((s) => !isWait(s) && s.activity?.state === "errored"), rest = v.list.filter((s) => !isWait(s) && s.activity?.state !== "working" && s.activity?.state !== "errored");
  return { need, run, err, rest, all: [...need, ...run, ...err, ...rest] };
};
const footMore = (more: number, count: number, cap = CAP) => more > 0 ? ctrl("more", `Show ${more} more`, "l-more", `Show ${more} more ${CHEV}`)
  : expanded && count > cap ? ctrl("less", "Show fewer", "l-more l-less", `Show fewer ${CHEV}`) : "";
const subHtml = (h?: string | null, repo?: string | null, br?: string | null, host?: string | null, title?: string) => {
  const p = [h && esc(h), repo && (repo !== title || br) ? (br ? `${esc(repo)} <code>@${esc(br)}</code>` : esc(repo)) : br ? `<code>@${esc(br)}</code>` : null, host && esc(host)].filter(Boolean);
  return p.length ? `<span class="r-sub">${p.join(" · ")}</span>` : "";
};
const barHtml = (sweep: boolean, link: string) => !card.can("tools") || sweep ? (link ? `<span class="r-ctrl">${link}</span>` : "")
  : `<span class="r-ctrl"><div class="r-seg" role="group" aria-label="Radar scope">${([["local", "Local"], ["fleet", "Fleet"], ["hosts", "Hosts"]] as const).map(([m, l]) => ctrl(`mode:${m}`, `${l} radar`, "r-seg-b", l, ` aria-pressed="${mode === m}"`)).join("")}</div>${ctrl("mode:refresh", "Refresh radar", "r-icon", SPIN, ` aria-busy="${busy}"`)}${link}</span>`;

async function snap(next: Mode): Promise<void> {
  if (!card.can("tools") || busy) return;
  const prev = mode; mode = next; busy = true;
  if (view.kind === "error") view = { kind: "loading", what: next === "hosts" ? "hosts" : "radar" };
  card.render();
  const on = next === "local" ? str(input.on) : next === "hosts" ? str(input.host) : null;
  try {
    const res = await card.call({ name: "scout_radar_snapshot", arguments: { mode: next, ...(on ? { on } : {}) } });
    busy = false; hydrate(res, next);
  } catch { busy = false; mode = prev; view = { kind: "error", what: next === "hosts" ? "hosts" : "radar", text: "Scout did not answer.", down: false }; card.render(); }
}

async function peek(ref: string, host: string | null, force: boolean): Promise<void> {
  const prev = briefs.get(ref);
  if (prev?.loading || (!force && prev?.data)) return;
  briefs.set(ref, { ...prev, loading: true, error: undefined }); card.render();
  try {
    const res = await card.call({ name: "scout_session_peek", arguments: { ref, ...(host ? { on: host } : {}) } });
    const sc = res.structuredContent as Record<string, unknown> | undefined;
    briefs.set(ref, !res.isError && sc && sc.ok !== false && Array.isArray(sc.recentActions)
      ? { data: sc as Brief } : { data: prev?.data, error: firstLine(resultText(res) || String(sc?.detail ?? "")) || "Could not read this session." });
  } catch { briefs.set(ref, { data: prev?.data, error: "Could not read this session." }); }
  card.render();
}

function act(key: string): void {
  const sep = key.indexOf(":"), verb = sep < 0 ? key : key.slice(0, sep), arg = sep < 0 ? "" : key.slice(sep + 1);
  card.linkFallback = null;
  if (verb === "mode") void snap(arg === "fleet" || arg === "hosts" || arg === "local" ? arg : mode);
  else if (verb === "row" || verb === "host") {
    openKey = openKey === arg ? null : arg; card.render();
    if (verb === "row" && openKey && view.kind === "radar" && !view.sweep && card.can("tools")) {
      const hit = bucketsOf(view).all.find((s) => keyOf(s) === openKey), ref = refOf(hit?.identity, view.nodeId);
      if (ref) void peek(ref, hit?.host && !hit.local ? hit.host : str(input.on), false);
    }
  } else if (verb === "more" || verb === "less") { expanded = verb === "more"; card.render(); }
  else if (verb === "peek") {
    const at = arg.lastIndexOf("|"), ref = at < 0 ? arg : arg.slice(0, at), host = at < 0 ? null : arg.slice(at + 1) || null;
    if (card.can("tools")) void peek(ref, host, true);
    else if (card.can("message")) void card.say(`Peek at Scout session ${ref}${host ? ` on ${host}` : ""}.`);
  } else if (verb === "reload" && view.kind === "session" && view.ref && !view.loading && card.can("tools")) {
    const { brief: prev, ref, host } = view;
    view = { ...view, loading: true, stale: false }; card.render();
    void card.call({ name: "scout_session_peek", arguments: { ref, ...(host ? { on: host } : {}) } }).then((res) => {
      const sc = res.structuredContent as Record<string, unknown> | undefined;
      view = !res.isError && sc && sc.ok !== false && Array.isArray(sc.recentActions) ? { kind: "session", brief: sc as Brief, ref, host } : { kind: "session", brief: prev, ref, host, stale: true };
      card.render();
    }, () => { view = { kind: "session", brief: prev, ref, host, stale: true }; card.render(); });
  } else if (verb === "retry") {
    const what = view.kind === "error" ? view.what : "radar";
    if (what === "session") void card.say("Peek at that Scout session again."); else void snap(what === "hosts" ? "hosts" : mode);
  } else if (verb === "setup") void card.say("Help me set up Scout on this machine.");
  else if (verb === "open") { const u = arg.startsWith("http") ? arg : card.page(arg); if (u) void card.open(u); }
}

function hydrate(res: CallToolResult, asked?: Mode): void {
  const what: Kind = asked === "hosts" ? "hosts" : view.kind === "loading" ? view.what : str(input.ref) || str(input.nativeSessionId) ? "session" : "host" in input ? "hosts" : "radar";
  if (res.isError) { view = { kind: "error", what, text: firstLine(resultText(res)) || "Scout could not read this.", down: runtimeUnavailable(res) }; card.render(); return; }
  const sc = (res.structuredContent ?? {}) as Record<string, any>;
  openKey = null; expanded = false;
  if (sc.mode === "hosts" || (Array.isArray(sc.machines) && !Array.isArray(sc.sessions) && !Array.isArray(sc.workingNow))) {
    mode = "hosts"; view = { kind: "hosts", machines: sc.machines ?? [] };
  } else if (sc.schema === "scout.session-brief/v1" || ("workspace" in sc && "recentActions" in sc)) {
    view = { kind: "session", brief: sc as Brief, ref: refOf((sc as Brief).identity) ?? str(input.ref), host: str(input.on) };
  } else if (sc.mode === "fleet" || Array.isArray(sc.workingNow) || Array.isArray(sc.waitingOnOperator)) {
    mode = "fleet";
    const list: Session[] = [...(sc.waitingOnOperator ?? []), ...(sc.workingNow ?? []), ...(sc.recentlyFinished ?? []).map((g: any) => g?.session).filter(Boolean)];
    const gaps = (sc.cantSee ?? []).map((g: any) => str(g?.host) && str(g?.why) ? `${g.host}: ${g.why}` : null).filter(Boolean);
    view = { kind: "radar", scope: sc.machines?.length ? plural(sc.machines.length, "machine") : "all machines", fleet: true, list, nodeId: null, total: list.length, sweep: null, gaps };
  } else {
    mode = "local";
    const list: Session[] = Array.isArray(sc.sessions) ? sc.sessions : [];
    const src: Array<{ harness?: string; availability?: string }> = sc.availability === "partial" && Array.isArray(sc.sources) ? sc.sources : [];
    const gap = (lbl: string, fn: (a?: string) => boolean) => { const n = src.filter((x) => fn(x?.availability)).map((x) => hName(x?.harness) ?? "a harness"); return n.length ? `${lbl}: ${n.slice(0, 3).join(", ")}${n.length > 3 ? ` +${n.length - 3}` : ""}` : null; };
    const sw = (res._meta as Record<string, any> | undefined)?.["openscout/sweep"];
    view = {
      kind: "radar", scope: str(input.on) ?? "this machine", fleet: false, list, nodeId: str(sc.nodeId),
      total: typeof sc.totalMatched === "number" ? sc.totalMatched : list.length,
      sweep: sw && typeof sw === "object" ? { read: str(sw.read)?.slice(0, 400) ?? undefined, open: typeof sw.open === "number" ? sw.open : undefined } : null,
      gaps: [gap("Still scanning", (a) => a === "not_scanned"), gap("Could not read", (a) => a === "unavailable" || a === "unknown")].filter((x): x is string => Boolean(x)),
    };
  }
  card.render();
}

function briefDrawer(d: { brief?: Brief; loading?: boolean; error?: string | null; goal?: string | null; doing?: string | null; wait?: string | null; where?: string | null; harness?: string | null; host?: string | null; path?: string | null; reload?: string | null; askPeek?: string | null }): string {
  const b = d.brief, wait = d.wait ?? (b?.activity?.state === "waiting_for_approval" ? str(b.blockers?.[0]) : null);
  const goal = str(b?.goal) ?? str(d.goal), doing = str(b?.latestIntent) ?? (d.doing !== goal ? str(d.doing) : null);
  const chg = b?.workspace?.changedCount ? `${plural(b.workspace.changedCount, "file")} changed${b.workspace.dirtyFiles?.length ? ` (${b.workspace.dirtyFiles.slice(0, 3).map((f) => f.split("/").pop()).join(", ")}${b.workspace.changedCount > 3 ? "…" : ""})` : ""}` : null;
  const steps = briefActionRows(b?.recentActions ?? []).slice(-3).reverse();
  const scope = [...(goal && doing && goal !== doing ? [["Goal", goal]] : []), ...(chg ? [["Files", chg]] : [])];
  const sec = (h: string, li: string[]) => li.length ? `<section><h4>${h}</h4><ul>${li.join("")}</ul></section>` : "";
  const lists = sec("Scope", scope.map(([k, val]) => `<li><span>${esc(val)}</span><span>${esc(k)}</span></li>`))
    + sec("Last steps", steps.map((st) => `<li><span>${esc(st.text + (st.count > 1 ? ` ×${st.count}` : ""))}</span><time>${esc(typeof st.at === "number" ? age(st.at) : "")}</time></li>`));
  const who = [d.harness, d.where, d.host, buildTag()].filter(Boolean).join(" · ");
  return `<div class="l-detail r-well">${wait ? `<p class="l-q">${esc(wait)}</p>` : ""}${doing || goal ? `<p class="l-said">${esc(doing ?? goal)}</p>` : ""}`
    + (lists ? `<div class="l-lists">${lists}</div>` : "") + (d.loading && !b ? `<p class="l-dim">Reading session…</p>` : "") + (d.error ? `<p class="l-dim" role="status">${esc(d.error)}</p>` : "")
    + `<footer><span class="l-who">${esc(who)}</span>`
    + (d.reload && card.can("tools") ? ctrl(d.reload, "Refresh session", "l-link", d.loading ? "Refreshing…" : "Refresh") : d.askPeek && card.can("message") ? ctrl(d.askPeek, "Peek in chat", "l-link", "Peek in chat") : "")
    + (card.web && d.path ? ctrl(`open:${d.path}`, "Open session", "l-link l-main", `Open session ${ARROW}`) : "") + `</footer></div>`;
}

function drawRow(s: Session, v: Extract<View, { kind: "radar" }>): string {
  const key = keyOf(s), isOpen = openKey === key, wait = isWait(s), mark = markOf(s.activity?.state, wait);
  const title = str(s.title) ?? str(s.goal) ?? str(s.headline) ?? str(s.agentNickname) ?? repoAt(s.repoName, s.branch, s.cwd) ?? "Session";
  const repo = repoOf(s.repoName, s.cwd), waitFor = str(s.approval) ?? (wait ? str(s.blockers?.[0]) : null), hl = str(s.headline) !== title ? str(s.headline) : null;
  const word = wait ? (cut(waitFor) ?? "Waiting on you") : mark === "failed" ? "Errored" : mark === "working" ? (cut(hl, 46) ?? radarDeliveryLabel(s.delivery) ?? "Working") : (radarDeliveryLabel(s.delivery) ?? "");
  const now = wait ? `<span class="l-pill" title="${esc(waitFor ?? word)}"><i class="l-wait"></i><span>${esc(word)}</span></span>` : word ? `<span class="l-quiet" title="${esc(hl ?? word)}">${esc(word)}</span>` : "";
  const host = s.host && !s.local ? s.host : str(input.on), path = pathOf(s.identity, host), ref = refOf(s.identity, v.nodeId), entry = ref ? briefs.get(ref) : undefined, peekKey = !v.sweep && ref ? `peek:${ref}|${host ?? ""}` : null;
  return `<li class="l-item m-${mark}${isOpen ? " l-open" : ""}">${ctrl(`row:${key}`, [title, hName(s.identity?.harness), word || "Idle"].filter(Boolean).join(", "), "l-row", `${coin({ harness: s.identity?.harness ?? null, name: repo ?? title, mark })}<span class="r-main"><span class="r-title" title="${esc(title)}">${esc(title)}</span>${subHtml(hName(s.identity?.harness), repo, str(s.branch), v.fleet && s.host && !s.local ? s.host : null, title)}</span><span class="l-now">${now}</span><time>${esc(ageOf(s.activity))}</time>${CHEV}`, ` aria-expanded="${isOpen}"`)}${card.web && path ? ctrl(`open:${path}`, `Open session: ${title}`, "l-jump", ARROW) : ""}${isOpen ? briefDrawer({ brief: entry?.data, loading: entry?.loading, error: entry?.error, goal: s.goal, doing: s.headline, wait: waitFor, where: repoAt(entry?.data?.workspace?.repoName ?? s.repoName, entry?.data?.workspace?.branch ?? s.branch, entry?.data?.cwd ?? s.cwd), harness: hName(s.identity?.harness), host, path, reload: peekKey, askPeek: !card.can("tools") ? peekKey : null }) : ""}</li>`;
}

function drawRadar(v: Extract<View, { kind: "radar" }>): string {
  const { need, run, err, rest, all } = bucketsOf(v), live = need.length + run.length + err.length;
  const idle = v.sweep ? (v.sweep.open ?? 0) : rest.length + Math.max(0, v.total - v.list.length);
  const tail = (...p: Array<string | false | 0>) => p.filter(Boolean).join(", ");
  const base = need.length ? [need.length === 1 ? "Waiting on you" : `${need.length} waiting on you`, tail(run.length && `${run.length} working`, err.length && `${err.length} errored`, idle && `${idle} idle`)].filter(Boolean).join(" — ")
    : run.length ? [`${run.length} working`, tail(err.length && `${err.length} errored`, idle && `${idle} idle`)].filter(Boolean).join(" — ")
    : err.length ? [`${err.length} errored`, idle && `${idle} idle`].filter(Boolean).join(" — ") : rest.length ? plural(idle || rest.length, "recent session") : "Radar";
  const right = v.sweep ? (card.can("message") ? ctrl("setup", "Set up Scout", "l-link l-main", "Set up Scout") : "") : card.web ? ctrl("open:/sessions", "Open Sessions", "l-link", `Sessions ${ARROW}`) : "";
  const head = `<header class="l-hd">${scoutMark()}<span class="l-sum">${esc(v.scope !== "this machine" ? `${base} · ${v.scope}` : base)}</span>${barHtml(Boolean(v.sweep), right)}</header>`;
  const notes = (v.gaps.length ? `<div class="r-note">${esc(v.gaps.join(" · "))}</div>` : "") + (v.sweep ? `<div class="r-note">${esc(v.sweep.read ?? "Read on this machine without the Scout runtime. No transcript was opened.")}</div>` : "");
  if (!all.length) return `<section class="ledger r-frame" aria-label="Scout radar">${head}${empty("Nothing needs you.", `No session is working right now.${idle ? ` ${plural(idle, "session")} idle.` : ""}`)}${notes}</section>`;
  const cap = Math.max(CAP, Math.min(live, 10));
  const groups = ([["Waiting on you", need], ["Working", [...run, ...err]], ["Recent", rest]] as Array<[string, Session[]]>).filter(([, l]) => l.length > 0);
  const titled = groups.length > 1 || (groups[0]?.[0] === "Recent" && !live);
  let room = expanded ? all.length : cap, shown = 0, body = "";
  for (const [lbl, list] of groups) {
    if (room <= 0) break;
    const s = list.slice(0, room); room -= s.length; shown += s.length;
    if (titled) body += `<div class="r-sec"><span>${esc(lbl)}</span><b>${list.length}</b></div>`;
    body += `<ul class="l-rows">${s.map((x) => drawRow(x, v)).join("")}</ul>`;
  }
  return `<section class="ledger r-frame" aria-label="Scout radar">${head}${body}${footMore(all.length - shown, all.length, cap)}${notes}</section>`;
}

function draw(): string {
  document.documentElement.style.setProperty("--l-phase", `${-(Math.round(performance.now()) % 2400)}ms`);
  const fb = card.linkFallback ? `<div class="c-link-fallback">Open: <span class="c-sel">${esc(card.linkFallback)}</span></div>` : "";
  if (view.kind === "loading") return noteHtml(view.what === "hosts" ? "Reading hosts…" : view.what === "session" ? "Reading session…" : "Scanning sessions…") + fb;
  if (view.kind === "error") return view.down ? noRuntime(card, view.what === "hosts" ? "Hosts" : view.what === "session" ? "Peek" : "Radar") : noteHtml(`Scout could not read this. ${view.text}`, card.can("tools") || (view.what === "session" && card.can("message")) ? ctrl("retry", "Try again", "l-link l-main", "Try again") : "") + fb;
  if (view.kind === "radar") return drawRadar(view) + fb;
  if (view.kind === "session") {
    const b = view.brief, wait = b.activity?.state === "waiting_for_approval", mark = markOf(b.activity?.state, wait);
    const title = str(b.title) ?? cut(b.goal, 90) ?? "Session", repo = repoOf(b.workspace?.repoName, b.cwd), word = wait ? (cut(b.blockers?.[0]) ?? "Waiting on you") : mark === "working" ? "Working" : str(b.activity?.state) ?? "Idle";
    const now = wait ? `<span class="l-pill"><i class="l-wait"></i><span>${esc(word)}</span></span>` : `<span class="l-quiet">${esc(word)}</span>`;
    return `<section class="ledger r-frame" aria-label="Scout session"><ul class="l-rows"><li class="l-item m-${mark} l-open"><div class="l-row">${coin({ harness: b.identity?.harness ?? null, name: repo ?? title, mark })}<span class="r-main"><span class="r-title" title="${esc(title)}">${esc(title)}</span>${subHtml(hName(b.identity?.harness), repo, str(b.workspace?.branch), view.host, title)}</span><span class="l-now">${now}</span><time>${esc(ageOf(b.activity))}</time><span></span></div>${briefDrawer({ brief: b, loading: view.loading, error: view.stale ? "Refresh failed. Showing the previous brief." : null, where: repoAt(b.workspace?.repoName, b.workspace?.branch, b.cwd), harness: hName(b.identity?.harness), host: view.host, path: pathOf(b.identity, view.host), reload: view.ref ? "reload" : null })}</li></ul></section>${fb}`;
  }
  const upCount = view.machines.filter((m) => m.reach === "answering").length, right = card.web ? ctrl("open:/hosts", "Open Hosts", "l-link", `Hosts ${ARROW}`) : "";
  const head = `<header class="l-hd">${scoutMark()}<span class="l-sum">${esc(view.machines.length ? `${upCount} of ${plural(view.machines.length, "machine")} answering` : "Hosts")}</span>${barHtml(false, right)}</header>`;
  if (!view.machines.length) return `<section class="ledger r-frame" aria-label="Scout hosts">${head}${empty("No machines yet.", "This machine has not joined a mesh.")}</section>${fb}`;
  const shown = view.machines.slice(0, expanded ? view.machines.length : CAP);
  const rows = shown.map((m, i) => {
    const up = m.reach === "answering", a = m.activity ?? {}, name = str(m.host) ?? str(m.nodeName) ?? "Machine", key = `${name}-${i}`, isOpen = openKey === key;
    const mark: CoinMark = !up ? "cancelled" : (a.working ?? 0) > 0 ? "working" : "idle";
    const sum = up ? [(a.working ?? 0) > 0 ? `${a.working} working` : "Idle", a.liveSessions ? plural(a.liveSessions, "session") : null].filter(Boolean).join(" · ") : "Not answering";
    const sub = [m.local ? "this machine" : "mesh host", typeof m.projects?.total === "number" ? plural(m.projects.total, "project") : null].filter(Boolean).join(" · ");
    const drawer = isOpen ? `<div class="l-detail r-well">${!up && (str(m.error) || str(m.next)) ? `<p class="l-said">${esc([str(m.error), str(m.next)].filter(Boolean).join(" — "))}</p>` : ""}<footer><span class="l-who">${esc([sub, buildTag()].filter(Boolean).join(" · "))}</span>${card.web ? ctrl("open:/hosts", "Open Hosts", "l-link l-main", `Open Hosts ${ARROW}`) : ""}</footer></div>` : "";
    return `<li class="l-item m-${mark}${isOpen ? " l-open" : ""}">${ctrl(`host:${key}`, `${name}, ${sum}`, "l-row", `${coin({ harness: null, name, mark })}<span class="r-main"><span class="r-title">${esc(name)}</span>${sub ? `<span class="r-sub">${esc(sub)}</span>` : ""}</span><span class="l-now"><span class="l-quiet">${esc(sum)}</span></span><time></time>${CHEV}`, ` aria-expanded="${isOpen}"`)}${drawer}</li>`;
  }).join("");
  return `<section class="ledger r-frame" aria-label="Scout hosts">${head}<ul class="l-rows">${rows}</ul>${footMore(view.machines.length - shown.length, view.machines.length)}</section>${fb}`;
}

card.start({
  input: (params: ToolInput) => {
    input = (params.arguments ?? {}) as Record<string, unknown>;
    const what: Kind = str(input.ref) || str(input.nativeSessionId) ? "session" : "host" in input ? "hosts" : "radar";
    mode = what === "hosts" ? "hosts" : input.allHosts === true ? "fleet" : "local";
    view = { kind: "loading", what }; card.render();
  },
  result: (res) => hydrate(res),
});

// room-panel.js: Module 2 of the Board UI (blessed-design.md, Round 3 contract).
// Owns the header, decision dock, conversation and folds, composer, the one inspector
// drawer, confirms, the key bar and every keyboard shortcut. The Tasks column belongs
// to dag-panel.js. This module never reads the wall clock: time comes from state.now.

import { stagesOf, meterHTML, trailHTML } from './dag-panel.js';

/* ------------------------------------------------------------------ seed */

// First lines of the proof files, read from this swarm's folder when the module was built.
const PREVIEWS = {
"spec-a-cockpit.md": {
"lines": 89,
"bytes": 4689,
"text": [
"# Spec A — Operator Cockpit Board UI",
"",
"Thesis: the operator should see, without asking, who holds each task, on which",
"host, for how long, and why the dispatcher did or did not start it. Every value",
"here is already a runtime record (`packages/runtime/src/vercel-board/` in",
"`../scout`): custody rows (`custody.ts`), policy steps (`policy.ts`), dispatch",
"decisions (`dispatcher.ts`) and each host's presence header (`service.ts`).",
"",
"## Layout zones (one page card, no inner frame)",
"",
"1. **Header row (44px).** Board · channel, dispatch policy (`swarm` / `manual`),",
"   a pause switch (`dispatch.enabled`), and the host strip: one chip per host",
"   running a connection: host name, agent count, last delta age.",
"2. **Task table (center, full width).** One row per task root:",
"   status dot · title · role (`for`) · holder (agent @ host) · **custody meter**",
"   · epoch · last decision. Grouped by `labels.round`; `needs` shown as an",
"   indented \"after: spec-a, spec-b\" line, not as a graph.",
"3. **Inspector (right, 360px, opens on row select).** Three stacked sections:",
"   Custody timeline, Dispatch trail, Flight. Closes with `Esc`; no modal.",
"4. **Event footer (one line, collapsible to a drawer).** Latest custody or",
"   dispatch event across the board, e.g. `spec-room · renewed 300s · air-local`.",
"",
"## Custody meter (the 60s / 300s lease)",
"",
"- A 72px hairline bar that drains toward `until`. Width maps to the lease the",
"  row actually holds: the first claim asks for 60s",
"  (`VERCEL_BOARD_FIRST_LEASE_SECONDS`), each renewal asks for 300s",
"  (`VERCEL_BOARD_LEASE_SECONDS`, Vercel's cap). A label shows the remaining",
"  seconds and which lease it is: `52s first`, `4m 10s renewed`.",
"- States map 1:1 to custody `state`, never to guesses:"
]
},
"spec-b-room.md": {
"lines": 88,
"bytes": 5481,
"text": [
"# Spec B (v2) — Ambient Team Room Board UI",
"",
"Thesis: a Board is a room. People talk on the left, work moves on the right, and the",
"room stays quiet until a person owes it a decision. Every element maps to records Scout",
"already holds: board tasks (`text`, `for`, `needs`, `labels`), claims and lease renewals,",
"and the three end verbs (`reply`, `--failed`, `--waiting-on`). No new record types.",
"",
"## Layout zones (one page card, no inner frame)",
"",
"1. **Room header (one row, 44px).** `General · scout/work`, dispatch policy chip",
"   (`swarm`), and a dot row of people and agents present. No second strip under it.",
"2. **Decision dock (top of the conversation, zero height when empty).** Open decision",
"   cards addressed to the viewer. The only zone that may grow without being asked.",
"3. **Conversation (left, ~58%).** Human messages, agent results, and folded ambient",
"   lines, in time order. Composer pinned at the bottom. The only place prose lives.",
"4. **Task rail (right, ~42%).** Tasks grouped by `labels.group`, then `labels.round`,",
"   then state: Asking → Running → Ready → Waiting on needs → Done (Done collapsed).",
"   A row holds exactly: status dot, title (first line of `text`), role, holder, elapsed.",
"",
"The two columns are linked, not merged. Hovering a rail row draws a hairline under its",
"messages in the conversation. Clicking a result in the conversation scrolls the rail to",
"its task. Below 900px the rail becomes a sheet behind a header toggle; the dock stays.",
"",
"## Folding routine agent chatter",
"",
"- **Classify by verb, never by body.** Claim, lease renewal, wake, acceptance receipt",
"  and `--progress` are routine. `reply`, `--failed` and `--waiting-on` are signal.",
"- **Fold key = task ref.** All routine events for one task collapse into one ambient",
"  line, anchored where the task was first claimed:",
"  `opus-speakeasy · spec-room · running 4m · 3 updates` (muted ink, 1px smaller)."
]
},
"spec-c-ledger.md": {
"lines": 89,
"bytes": 4687,
"text": [
"# Spec C — DAG & Receipt Ledger Board UI",
"",
"Thesis: a plan is a set of stages, and each finished task leaves a receipt that",
"nobody edits. The operator moves through stages, reads receipts, and opens the",
"artifact a task produced without leaving the page. Fields map to runtime records in `../scout/packages/runtime/src/vercel-board/`:",
"task `needs` / `labels` / `epoch`, `vercel_board_task_events`, custody rows,",
"and promotions (`promoted_by`).",
"",
"## Layout zones (one page card, no inner frame)",
"",
"1. **Plan header (one row, 44px).** Plan name (`planningTaskId`), channel,",
"   stage count, and a done count measured from settled tasks: `5 of 8 settled`.",
"2. **Stage rail (top, full width, 72px).** The primary navigation. Columns are",
"   stages, ordered by dependency depth from `needs`, not by time. A fan-out stage",
"   shows its parallel tasks as a stack of status dots; a fan-in stage shows one",
"   node with hairlines back to each dependency. Labels come from",
"   `labels.round` / `labels.stage` when present, else \"Stage N\".",
"3. **Stage body (center).** The selected stage's tasks as receipt cards, one",
"   per task, in a single column. Fan-out stages read as siblings; the fan-in",
"   task sits alone with its inputs listed above it.",
"4. **Preview pane (right, 420px).** Opens on the artifact selected in a receipt.",
"   It shows one artifact at a time. `Esc` closes it.",
"",
"## Stage rail rules",
"",
"- Depth is computed: a task with no `needs` is stage 1; otherwise one more than",
"  its deepest dependency. Tasks that share a depth share a stage.",
"- A stage's dot is the worst state inside it: red failed, amber blocked, blue",
"  running, hollow ready or waiting, green when every task settled.",
"- Selecting a fan-in node highlights the hairlines to its inputs and dims"
]
},
"blessed-spec.md": {
"lines": 147,
"bytes": 8741,
"text": [
"# Blessed Spec — Scout Board UI (Round 1 verdict)",
"",
"Thesis: a Board is a room where people talk and work moves, and every piece of work can",
"be traced back to a runtime record. Spec B's room is the main structure. Spec A supplies",
"the live custody view, and Spec C supplies the record left when work settles. All three",
"are one page, not three modes. No new record types: everything below reads from",
"`packages/runtime/src/vercel-board/` (custody rows, policy steps, task events,",
"presence headers) and from board tasks (`text`, `for`, `needs`, `labels`, `epoch`).",
"",
"## Layout (one page card on #0B0B0D, no inner frame)",
"",
"1. **Header (44px).** `General · scout/work` · policy chip (`swarm`, `swarm · relaxed`",
"   when any `trust.*` setting is widened, `manual`) · pause switch (`dispatch.enabled`)",
"   · host chips (host name, agent count; muted `quiet 11m` after 600s with no delta).",
"   One row. Nothing stacks under it.",
"2. **Conversation (left, 56%).** Decision dock on top (zero height when empty), then",
"   human messages, agent results and folded ambient lines in time order. The composer is",
"   pinned at the bottom. This is the only column with prose.",
"3. **Tasks (right, 44%).** Tasks grouped by **stage**, ordered by depth computed from",
"   `needs` (no needs = stage 1; else 1 + deepest dependency). Stage header:",
"   `Stage 2 · 1-spec · fan-in` + worst-state dot + `3 of 3 needs met`. Labels come from",
"   `labels.round` / `labels.stage`, else \"Stage N\". Settled stages collapse to the header.",
"4. **Inspector (drawer over the Tasks column, 440px, opens on row select, `Esc` closes).**",
"   Live task: Custody → Dispatch trail → Flight. Settled task: Receipt → Proof preview.",
"   This is the only drawer. Artifact previews open inside it, not in a fourth pane.",
"",
"Below 900px the Tasks column becomes a sheet behind a header toggle; the dock stays.",
"",
"## Task row (exactly these cells)",
""
]
}
};

const at = (hms) => { const [h, m, s] = hms.split(':').map(Number); return new Date(2026, 11, 1, h, m, s).getTime(); };
const proof = (name) => PREVIEWS[name] ? { name, lines: PREVIEWS[name].lines, bytes: PREVIEWS[name].bytes } : { name, lines: null, bytes: null };

const PLAN_TRAIL = (role) => [
  { step: 'guard:not-synced', outcome: 'pass', reason: '' },
  { step: 'guard:operator-authored', outcome: 'pass', reason: '' },
  { step: 'guard:first-claim', outcome: 'pass', reason: '' },
  { step: 'resolve', outcome: 'pass', reason: 'plan board-builds-board-v2' },
  { step: 'match', outcome: 'pass', reason: '' },
  { step: 'pick', outcome: 'claim', reason: `kept for ${role}` },
];

export function createSeedState() {
  const task = (o) => ({
    agent: null, host: null, epoch: null, lease: null, claimedAt: null, settledAt: null, flight: null,
    promotedBy: null, detail: null, trail: null, priorClaims: [], question: null, result: null, proof: [],
    ...o,
  });
  // Modeled moment: Round 2 under way. Settle times and proof sizes come from the files.
  // Agent names that no record gives are null; the receipt shows `not recorded`.
  const tasks = [
    task({ key: 'spec-cockpit', title: 'Spec A: Operator Cockpit Board UI', round: '1-spec', role: 'builder', needs: [], state: 'settled',
      epoch: 1, claimedAt: at('23:26:29'), settledAt: at('23:29:22'), trail: PLAN_TRAIL('builder'),
      proof: [proof('spec-a-cockpit.md')],
      text: 'Design a concise, grounded UI spec for a next-generation Vercel Board interface inside Scout, taking the Operator Cockpit thesis: live 60s/300s lease custody indicators, 3-guard dispatcher explainers, and multi-machine agent presence. Write ./spec-a-cockpit.md.' }),
    task({ key: 'spec-room', title: 'Spec B: Ambient Team Room Board UI', round: '1-spec', role: 'builder', needs: [], state: 'settled',
      agent: 'openscout-agent', host: 'air-local', epoch: 1, claimedAt: at('23:26:31'), settledAt: at('23:29:09'), flight: 'flt-mx5mln2q-qosv98',
      trail: PLAN_TRAIL('builder'), proof: [proof('spec-b-room.md')],
      result: 'Classify agent chatter by its lifecycle verb, never by what the message says. Routine events fold into one muted line per task that updates in place; only reply, failed and waiting-on show as full rows.',
      text: 'Design a concise, grounded UI spec for a next-generation Vercel Board interface inside Scout, taking the Ambient Team Room thesis: human Conversation and structured Tasks side-by-side, quiet folding of routine agent chatter, and crisp inline human decision cards when a task blocks. Write ./spec-b-room.md.' }),
    task({ key: 'spec-ledger', title: 'Spec C: DAG & Receipt Ledger Board UI', round: '1-spec', role: 'builder', needs: [], state: 'settled',
      epoch: 2, claimedAt: at('23:28:41'), settledAt: at('23:32:56'), trail: PLAN_TRAIL('builder'), proof: [proof('spec-c-ledger.md')],
      priorClaims: [{ epoch: 1, state: 'lost', detail: 'unanswered claim lapsed', heldMs: 60000 }],
      text: 'Design a concise, grounded UI spec for a next-generation Vercel Board interface inside Scout, taking the DAG & Receipt Ledger thesis: fan-out/fan-in dependency stages as primary navigation, immutable claim/completion receipts, and instant inline artifact previews. Write ./spec-c-ledger.md.' }),
    task({ key: 'judge-spec', title: 'Judge Round 1: Synthesize Blessed Board UI Spec', round: '1-spec', role: 'reviewer', needs: ['spec-cockpit', 'spec-room', 'spec-ledger'], state: 'settled',
      epoch: 1, claimedAt: at('23:33:01'), settledAt: at('23:33:46'), trail: PLAN_TRAIL('reviewer'), proof: [proof('blessed-spec.md')],
      result: 'B’s room is the main structure. A provides the live custody view and C provides the record left when work settles. All three sit on one page, not three modes.',
      text: 'You are the sole adjudicator for Round 1. Read spec-a-cockpit.md, spec-b-room.md and spec-c-ledger.md. Judge them candidly, cut bloat, and synthesize one crisp Blessed Spec at ./blessed-spec.md.' }),

    task({ key: 'proto-a', title: 'Prototype A: Editorial DAG Ledger UI', round: '2-prototypes', role: 'builder', needs: ['judge-spec'], state: 'held',
      epoch: 1, claimedAt: at('23:34:07'), trail: PLAN_TRAIL('builder'),
      lease: { kind: 'renewed', seconds: 300, until: at('23:40:07'), renewals: 1, renewalsStopped: true },
      text: 'Read blessed-spec.md and build a standalone, self-contained interactive HTML prototype emphasizing the Editorial DAG Ledger layout. Write ./proto-a.html.' }),
    task({ key: 'proto-b', title: 'Prototype B: Split Room & Review Drawer UI', round: '2-prototypes', role: 'builder', needs: ['judge-spec'], state: 'held',
      agent: 'openscout-agent', host: 'air-local', epoch: 1, claimedAt: at('23:34:07'), flight: 'flt-mx5msnx4-w66xwz', trail: PLAN_TRAIL('builder'),
      lease: { kind: 'renewed', seconds: 300, until: at('23:43:50'), renewals: 2, renewalsStopped: false },
      text: 'Read blessed-spec.md and build a standalone, self-contained interactive HTML prototype emphasizing Conversation + Tasks side-by-side with an interactive task detail & approval drawer. Write ./proto-b.html.' }),
    task({ key: 'proto-c', title: 'Prototype C: Keyboard-First Swarm Cockpit UI', round: '2-prototypes', role: 'builder', needs: ['judge-spec'], state: 'blocked',
      epoch: 1, claimedAt: at('23:34:08'), trail: PLAN_TRAIL('builder'), detail: 'question: lease length for the demo countdown',
      question: { asked: 'arach', at: at('23:35:52'), text: 'The demo countdown needs a lease length. Should the prototype run the runtime’s real 60s first / 300s renewed leases, or compress them to 6s / 30s so a reviewer sees a full lease cycle in under a minute?',
        options: ['Real leases', 'Compress to 6s / 30s'], default: 'Real leases', deadline: at('23:47:52') },
      text: 'Read blessed-spec.md and build a standalone, self-contained interactive HTML prototype emphasizing live lease countdowns, 3-guard dispatcher inspection, and j/k/Enter keyboard navigation. Write ./proto-c.html.' }),
    task({ key: 'judge-ui', title: 'Judge Round 2: Critique Prototypes & Lock Blessed Design', round: '2-prototypes', role: 'reviewer', needs: ['proto-a', 'proto-b', 'proto-c'], state: 'waiting',
      text: 'You are the sole adjudicator for Round 2. Read and critique proto-a.html, proto-b.html and proto-c.html. Synthesize the winning layout, tokens and interactions into ./blessed-design.md and define the Round 3 module contract.' }),

    task({ key: 'collab-dag', title: 'Slice 1: Live Task DAG, Lease Rail & Guard Inspector', round: '3-collaborate', role: 'builder', needs: ['judge-ui'], state: 'waiting',
      text: 'Read blessed-design.md and implement ./final/dag-panel.js exporting mountDagPanel(container, state, onSelectTask).' }),
    task({ key: 'collab-room', title: 'Slice 2: App Shell, Conversation View & Detail Drawer', round: '3-collaborate', role: 'builder', needs: ['judge-ui'], state: 'waiting',
      text: 'Read blessed-design.md and implement ./final/index.html and ./final/room-panel.js, and mount mountDagPanel from ./dag-panel.js.' }),
    task({ key: 'final-ship', title: 'Final Integration & Verification', round: '3-collaborate', role: 'reviewer', needs: ['collab-dag', 'collab-room'], state: 'waiting',
      text: 'Inspect final/index.html, dag-panel.js and room-panel.js. Fix any integration mismatch so the page loads cleanly with ES modules, and write ./REPORT.md.' }),
  ];

  const e = (hms, verb, text) => ({ at: at(hms), verb, text });
  const events = {
    'spec-cockpit': [e('23:26:29', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:26:31', 'accept', 'ask accepted'), e('23:27:29', 'renew', 'renewed · 300s')],
    'spec-room': [e('23:26:31', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:26:32', 'wake', 'woke openscout-agent @ air-local'), e('23:26:33', 'accept', 'ask accepted'), e('23:27:31', 'renew', 'renewed · 300s')],
    'spec-ledger': [e('23:26:30', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:27:30', 'lost', 'unanswered claim lapsed'), e('23:28:41', 'claim', 'claimed · epoch 2 · first lease 60s'), e('23:28:43', 'accept', 'ask accepted'), e('23:29:41', 'renew', 'renewed · 300s')],
    'judge-spec': [e('23:33:01', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:33:02', 'accept', 'ask accepted')],
    'proto-a': [e('23:34:07', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:34:09', 'accept', 'ask accepted'), e('23:35:07', 'renew', 'renewed · 300s')],
    'proto-b': [e('23:34:07', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:34:08', 'wake', 'woke openscout-agent @ air-local'), e('23:34:10', 'accept', 'ask accepted'), e('23:35:07', 'renew', 'renewed · 300s'), e('23:38:50', 'renew', 'renewed · 300s')],
    'proto-c': [e('23:34:08', 'claim', 'claimed · epoch 1 · first lease 60s'), e('23:34:10', 'accept', 'ask accepted')],
  };

  // No human chatter: the seed holds only plan posts and runtime-derived lines.
  const feed = [
    { kind: 'plan', at: at('23:26:04'), text: 'plan board-builds-board-v2 · round 1-spec · 4 tasks' },
    { kind: 'amb', at: at('23:26:29'), key: 'spec-cockpit' },
    { kind: 'amb', at: at('23:26:30'), key: 'spec-ledger' },
    { kind: 'amb', at: at('23:26:31'), key: 'spec-room' },
    { kind: 'result', at: at('23:29:09'), key: 'spec-room' },
    { kind: 'result', at: at('23:29:22'), key: 'spec-cockpit' },
    { kind: 'result', at: at('23:32:56'), key: 'spec-ledger' },
    { kind: 'fanin', at: at('23:32:58'), key: 'judge-spec', text: 'judge-spec unblocked · 3 of 3 needs met' },
    { kind: 'amb', at: at('23:33:01'), key: 'judge-spec' },
    { kind: 'result', at: at('23:33:46'), key: 'judge-spec' },
    { kind: 'plan', at: at('23:33:58'), text: 'plan board-builds-board-v2 · round 2-prototypes · 4 tasks' },
    { kind: 'fanin', at: at('23:34:01'), key: 'proto-a', text: 'proto-a, proto-b, proto-c unblocked · judge-spec settled' },
    { kind: 'amb', at: at('23:34:07'), key: 'proto-a' },
    { kind: 'amb', at: at('23:34:07'), key: 'proto-b' },
    { kind: 'amb', at: at('23:34:08'), key: 'proto-c' },
    { kind: 'wait', at: at('23:35:52'), key: 'proto-c' },
  ];

  return {
    board: 'General', channel: 'scout/work', plan: 'board-builds-board-v2', planAuthor: 'arach',
    policy: { mode: 'swarm', relaxed: false, dispatchOn: true },
    hosts: [{ name: 'air-local', agents: 1, lastDeltaAt: at('23:38:50') }, { name: 'mini', agents: 0, lastDeltaAt: at('23:28:10') }],
    viewer: 'arach',
    now: at('23:39:30'),
    tasks, feed, events,
  };
}

/* --------------------------------------------------------------- helpers */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const clock = (ms, secs) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}${secs ? ':' + pad(d.getSeconds()) : ''}`; };
const dur = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); const m = Math.floor(s / 60); const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : m ? `${m}m ${pad(s % 60)}s` : `${s}s`; };
const left = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
const nr = (v) => (v === null || v === undefined || v === '') ? '<span class="nr">not recorded</span>' : `<span class="v">${esc(v)}</span>`;
const shortPaths = (s) => String(s).replace(/(?:\/[\w.@-]+)+\/([\w.@-]+)/g, '$1');
const LIVE = new Set(['claiming', 'claim_unknown', 'held', 'blocked', 'settling']);

/* ------------------------------------------------------------------ room */

export function mountRoom(root, state, opts = {}) {
  const $ = (id) => root.querySelector('#' + id) || document.getElementById(id);
  const dag = () => (typeof opts.dag === 'function' ? opts.dag() : opts.dag) || null;
  const ui = {
    drawer: null, step: undefined, confirm: null, preview: null, showAllCards: false,
    focusCard: 0, expanded: new Set(), hostFilter: null, moreText: false, flash: null,
  };
  const byKey = () => Object.fromEntries(state.tasks.map((t) => [t.key, t]));
  const task = (k) => state.tasks.find((t) => t.key === k);
  const events = (k) => (state.events[k] ||= []);
  const stageOf = (k) => (stagesOf(state.tasks).find((s) => s.keys.includes(k)) || {}).n;
  const current = () => ui.drawer || dag()?.focused() || null;

  /* ---------- header ---------- */
  function renderHeader() {
    const p = state.policy;
    const hosts = state.hosts.map((h) => {
      const quiet = state.now - h.lastDeltaAt > 600000;
      return `<button class="chip ${ui.hostFilter === h.name ? 'on' : ''}" data-host="${esc(h.name)}" title="Filter tasks to this host">${esc(h.name)} · ${h.agents}${quiet ? ` <span class="i3">quiet ${Math.floor((state.now - h.lastDeltaAt) / 60000)}m</span>` : ''}</button>`;
    }).join('');
    $('hdr').innerHTML = `<span class="name">${esc(state.board)} <span class="ch">· ${esc(state.channel)}</span></span>
      <span class="chip" title="Dispatch policy for this channel">${esc(p.mode)}${p.relaxed ? ' · relaxed' : ''}</span>
      <button class="switch ${p.dispatchOn ? '' : 'off'}" data-act="pause" title="dispatch.enabled (p)"><span class="tr"></span><span>${p.dispatchOn ? 'dispatch on' : 'dispatch paused'}</span></button>
      <span class="hosts">${hosts}</span><span class="hosts-n chip">${state.hosts.length} hosts</span>
      <span class="sp"></span>
      <button class="chip view-toggle" data-act="sheet">Tasks</button>
      <button class="keys-btn" data-act="keys">Keys ?</button>`;
  }

  /* ---------- decision dock ---------- */
  const openCards = () => state.tasks.filter((t) => t.state === 'blocked' && t.question && t.question.asked === state.viewer)
    .sort((a, b) => a.question.at - b.question.at);
  function cardHTML(t, focused, inDrawer) {
    const q = t.question;
    return `<div class="card ${focused ? 'focus' : ''}" data-card="${t.key}">
      <div class="t"><span class="dot d-blocked"></span>${esc(t.title)}<span class="k">${esc(t.role)} · ${esc(t.key)}</span></div>
      <div class="q">${esc(q.text)}</div>
      <div class="opts">${q.options.map((o, i) => `<button class="opt ${o === q.default ? 'primary' : ''}" data-answer="${t.key}" data-i="${i}"><kbd>${i + 1}</kbd>${esc(o)}</button>`).join('')}</div>
      <div class="foot"><span class="mono" data-deadline="${t.key}">Proceeds with “${esc(q.default)}” in ${left(q.deadline - state.now)}</span>
      ${inDrawer ? '' : `<button class="link" data-open="${t.key}">open task</button>`}</div></div>`;
  }
  function renderDock() {
    const cards = openCards();
    if (ui.focusCard >= cards.length) ui.focusCard = 0;
    if (!cards.length) { $('dock').innerHTML = ''; return; }
    const shown = ui.showAllCards ? cards : cards.slice(0, 3);
    $('dock').innerHTML = `<div class="dock-h"><span>Decisions for you</span><span class="mono">${cards.length}</span></div>`
      + shown.map((t, i) => cardHTML(t, i === ui.focusCard, false)).join('')
      + (cards.length > 3 && !ui.showAllCards ? `<button class="more-btn" data-act="more-cards">+${cards.length - 3} more</button>` : '');
  }

  /* ---------- conversation ---------- */
  const counts = (k) => events(k).filter((e) => e.verb === 'renew' || e.verb === 'progress').length;
  function ambText(t) {
    const who = `<b>${esc(t.agent || t.key)}</b>${t.agent ? ` · ${esc(t.key)}` : ''}`;
    const n = counts(t.key); const upd = `${n} update${n === 1 ? '' : 's'}`;
    if (t.state === 'settled') return `${who} · done in ${dur(t.settledAt - t.claimedAt)}`;
    if (t.state === 'lost' || t.state === 'failed') return `${who} · ${t.state} · ${esc(t.detail || '')}`;
    if (t.state === 'blocked') return `${who} · asking ${esc(t.question?.asked || state.viewer)} · ${upd}`;
    if (!t.claimedAt) return `${who} · ${esc(t.state)}`;
    return `${who} · running <span data-run="${t.key}">${dur(state.now - t.claimedAt)}</span> · ${upd}`;
  }
  const proofChips = (t) => (t.proof || []).map((p) => `<button class="pchip" data-proof="${t.key}" data-file="${esc(p.name)}">${esc(p.name)}${p.lines ? ` · ${p.lines} lines` : ''}</button>`).join('');
  function feedItem(f) {
    const ts = `<span class="ts">${clock(f.at)}</span>`;
    const t = f.key ? task(f.key) : null;
    switch (f.kind) {
      case 'human': return `<div class="it">${ts}<div class="body"><span class="who">${esc(f.who)}</span>${esc(f.text)}</div></div>`;
      case 'plan': case 'fanin': case 'receipt':
        return `<div class="it rec" ${f.key ? `data-open="${f.key}"` : ''}>${ts}<div class="body">${esc(f.text)}</div></div>`;
      case 'amb': {
        if (!t) return '';
        const open = ui.expanded.has(t.key); const evs = events(t.key);
        return `<div class="it amb ${ui.flash === 'amb-' + t.key ? 'flash' : ''}" data-amb="${t.key}" id="amb-${t.key}">${ts}<div class="body"><span class="dot sm d-${t.state}"></span>${ambText(t)}
          ${open ? `<div class="fold">${evs.slice(-8).map((e) => `<div><span>${clock(e.at, true)}</span><span>${esc(e.text)}</span></div>`).join('')}${evs.length > 8 ? `<div><button class="link" data-open="${t.key}">open task</button></div>` : ''}</div>` : ''}</div></div>`;
      }
      case 'result': {
        if (!t) return '';
        return `<div class="it sig ${ui.flash === 'res-' + t.key ? 'flash' : ''}" data-open="${t.key}" id="res-${t.key}">${ts}<div class="body"><span class="dot d-settled" style="margin-right:7px"></span><span class="who">${esc(t.agent || t.key)}</span><span class="ref">${esc(t.title)}</span>
          ${t.result ? `<div class="q">${esc(t.result)}</div>` : ''}<div class="pchips">${proofChips(t)}</div></div></div>`;
      }
      case 'wait':
        if (!t) return '';
        return `<div class="it sig" data-open="${t.key}">${ts}<div class="body"><span class="dot d-blocked" style="margin-right:7px"></span><span class="who">${esc(t.agent || t.key)}</span><span class="ref">is waiting on ${esc(t.question?.asked || state.viewer)} · ${esc(t.title)}</span></div></div>`;
      case 'lost': case 'failed':
        return `<div class="it sig" data-open="${f.key}">${ts}<div class="body"><span class="dot d-${f.kind}" style="margin-right:7px"></span><span class="who">${esc(f.key)}</span><span class="ref">${esc(f.text)}</span></div></div>`;
      default: return '';
    }
  }
  function renderFeed(stick) {
    const wrap = $('feedWrap');
    const atBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 40;
    $('feed').innerHTML = [...state.feed].sort((a, b) => a.at - b.at).map(feedItem).join('');
    if (stick || atBottom) wrap.scrollTop = wrap.scrollHeight;
  }

  /* ---------- drawer ---------- */
  function previewHTML(t, name) {
    const p = PREVIEWS[name];
    if (!p) return `<div class="preview"><div class="ph"><span>${esc(name)}</span><span>missing</span></div></div>`;
    return `<div class="preview"><div class="ph"><span>${esc(name)}</span><span>${p.lines} lines · ${p.bytes} bytes · first ${p.text.length}</span></div>`
      + p.text.map((l, i) => `<div class="ln"><span>${i + 1}</span><span>${esc(l)}</span></div>`).join('') + '</div>';
  }
  function custodyHTML(t) {
    let det = '';
    if (t.state === 'held' && t.lease?.renewalsStopped) det = `<div class="det warn">renewals stopped · ${t.host ? esc(t.host) + ' has' : 'the holder has'} not renewed since ${clock(t.lease.until - t.lease.seconds * 1000, true)}</div>`;
    else if (t.state === 'blocked') det = `<div class="det warn">${esc(t.detail || 'question')} · the board holds the task, no lease runs</div>`;
    else if ((t.state === 'lost' || t.state === 'failed' || t.state === 'claim_unknown') && t.detail) det = `<div class="det ${t.state === 'claim_unknown' ? 'warn' : 'bad'}">${esc(t.detail)}</div>`;
    else if (t.detail) det = `<div class="det ok">${esc(t.detail)}</div>`;
    const evs = events(t.key).slice(-6);
    return `${t.lease && t.state !== 'blocked' ? `<div data-dmeter>${meterHTML(t, state.now)}</div>` : ''}${det}
      <div class="grid"><span class="k">holder</span>${t.agent ? `<span class="v">${esc(t.agent)}${t.host ? ' @ ' + esc(t.host) : ''}</span>` : nr(null)}
      <span class="k">epoch</span>${nr(t.epoch)}
      <span class="k">claimed</span>${nr(t.claimedAt ? clock(t.claimedAt, true) : null)}
      ${t.lease && t.state !== 'blocked' ? `<span class="k">until</span><span class="v">${clock(t.lease.until, true)} · renewals ${t.lease.renewals}</span>` : ''}
      ${t.promotedBy ? `<span class="k">promoted</span><span class="v">by ${esc(t.promotedBy)}</span>` : ''}</div>
      ${evs.length ? `<div class="evs">${evs.map((e) => `<div>${clock(e.at, true)} · ${esc(e.text)}</div>`).join('')}</div>` : ''}`;
  }
  function receiptHTML(t) {
    const renewals = events(t.key).filter((e) => e.verb === 'renew').length;
    return `${(t.priorClaims || []).map((c) => `<div class="prior">epoch ${c.epoch} · ${esc(c.state)} · ${esc(c.detail)} · ${dur(c.heldMs)}</div>`).join('')}
      <div class="grid">
        <span class="k">planned</span><span class="v">${state.planAuthor ? esc(state.planAuthor) + ' ' : ''}via Scout · plan ${esc(state.plan)}</span>
        <span class="k">claimed</span>${t.agent ? `<span class="v">${esc(t.agent)}${t.host ? ' @ ' + esc(t.host) : ''} · epoch ${t.epoch ?? '—'} · ${clock(t.claimedAt, true)}</span>` : nr(null)}
        <span class="k">held</span><span class="v">${t.claimedAt && t.settledAt ? dur(t.settledAt - t.claimedAt) : '—'} · renewals ${renewals}</span>
        ${t.promotedBy ? `<span class="k">promoted</span><span class="v">by ${esc(t.promotedBy)}</span>` : ''}
        <span class="k">settled</span>${nr(t.settledAt ? clock(t.settledAt, true) : null)}
        <span class="k">result</span>${t.result ? `<span class="v quote">${esc(t.result)}</span>` : nr(null)}
      </div>
      <div class="pchips" style="margin-top:10px">${proofChips(t)}</div>
      ${ui.preview && ui.preview.key === t.key ? previewHTML(t, ui.preview.file) : ''}`;
  }
  const labelsLine = (t) => `round ${esc(t.round)} · group ${esc(state.plan)}`;
  function renderDrawer() {
    const dw = $('drawer');
    const t = ui.drawer && task(ui.drawer);
    if (!t) { dw.classList.remove('open'); return; }
    dw.classList.add('open');
    const n = stageOf(t.key);
    $('dwH').innerHTML = `<div class="top"><span class="dot d-${t.state}"></span><span class="mono i3" style="font-size:11px">Stage ${n ?? '—'} · ${esc(t.key)}</span><button class="x" data-act="close">Esc</button></div>
      <h2>${esc(t.title)}</h2><div class="meta">${esc(t.role)} · ${esc(t.state.replace('_', ' '))}${t.needs.length ? ' · after ' + t.needs.map(esc).join(', ') : ''}</div>
      <div class="meta">${labelsLine(t)}</div>`;
    const flight = `<div class="sec"><h3>Flight</h3><div class="grid"><span class="k">flight</span>${nr(t.flight)}${t.flight ? `<span class="k">session</span><span class="v"><button class="link">open session</button></span>` : ''}</div></div>`;
    const text = `<div class="sec"><h3>Task</h3><div class="tasktext ${ui.moreText ? '' : 'clip'}">${esc(shortPaths(t.text))}</div>${ui.moreText ? '' : '<button class="link" data-act="more-text" style="font-size:12px">more</button>'}</div>`;
    const dispatch = t.trail ? `<div class="sec"><h3>Dispatch${ui.step !== undefined ? ` · step ${ui.step + 1} of ${t.trail.length}` : ''}</h3>${trailHTML(t, { step: ui.step })}</div>` : '';
    let body = '';
    if (t.state === 'blocked' && t.question) {
      body += `<div class="sec"><h3>Decision</h3>${cardHTML(t, true, true)}
        <div class="ans"><input id="freeAns" placeholder="Or answer in your own words"><button class="act" data-answer="${t.key}" data-free="1">Send</button></div></div>`;
    }
    if (t.state === 'settled' || t.state === 'failed') {
      body += `<div class="sec"><h3>Receipt</h3>${receiptHTML(t)}</div>${flight}${text}`;
    } else if (t.state === 'waiting' || t.state === 'ready') {
      const by = byKey();
      body += `<div class="sec"><h3>Needs</h3><div class="needs">${t.needs.length ? t.needs.map((k) => `<div><span class="dot d-${by[k]?.state || 'waiting'}"></span><button class="link mono" style="font-size:12px" data-open="${k}">${esc(k)}</button><span class="mono i3" style="font-size:11px">${esc(by[k]?.state || '')}</span></div>`).join('') : '<span class="i3">none</span>'}</div></div>`;
      body += dispatch + text;
    } else {
      if ((t.priorClaims || []).length) body += `<div class="sec"><h3>Earlier claims</h3>${t.priorClaims.map((c) => `<div class="prior">epoch ${c.epoch} · ${esc(c.state)} · ${esc(c.detail)} · ${dur(c.heldMs)}</div>`).join('')}</div>`;
      body += `<div class="sec"><h3>Custody</h3>${custodyHTML(t)}</div>${dispatch}${flight}${text}`;
    }
    $('dwB').innerHTML = body;
    renderDrawerFoot(t);
  }
  function renderDrawerFoot(t) {
    let html = '';
    const btn = (act, label) => ui.confirm === act
      ? `<button class="act primary" data-act="${act}">Confirm ${label.toLowerCase()}</button><button class="act" data-act="cancel">Cancel</button>`
      : `<button class="act" data-act="${act}">${label}</button>`;
    if (t.state === 'held') html = btn('release', 'Release') + `<span class="note">Returns the task to the board.</span>`;
    else if (t.state === 'lost' || t.state === 'ready') html = btn('claim', 'Start claim') + `<span class="note">${state.policy.dispatchOn ? 'Starts a claim through the runtime.' : 'Dispatch is paused.'}</span>`;
    else if (t.state === 'blocked') html = `<span class="note">Answer above. The reply goes to ${esc(t.key)} by task ref.</span>`;
    else if (t.state === 'settled') html = `<span class="note">The receipt is written once. Corrections are new messages.</span>`;
    else if (t.state === 'waiting') html = `<span class="note">Dispatch starts it when its needs settle.</span>`;
    $('dwF').innerHTML = html;
  }

  /* ---------- key bar ---------- */
  function keysFor(t) {
    const k = [['j/k', 'move'], ['[ ]', 'stage']];
    if (!t) return k.concat([['/', 'message'], ['?', 'keys']]);
    k.push(ui.drawer ? ['Esc', 'close'] : ['Enter', 'inspect']);
    if (t.state === 'blocked' && t.question) k.push(['1–' + t.question.options.length, 'answer']);
    if (t.state === 'held') k.push(['r', 'release']);
    if (t.state === 'lost' || t.state === 'ready') k.push(['c', 'start claim']);
    if (ui.drawer && t.trail) k.push(['g', 'next guard']);
    if (t.proof?.length) k.push(['o', 'proof']);
    if (state.feed.some((f) => f.key === t.key)) k.push(['x', 'find in room']);
    k.push(['?', 'keys']);
    return k;
  }
  function renderKeybar() {
    const t = current() && task(current());
    let cur = '<span class="i3">no task focused</span>';
    if (t) {
      let time = '';
      if (t.lease && (t.state === 'held' || t.state === 'claiming')) time = ` · ${left(t.lease.until - state.now)} left${t.lease.renewalsStopped ? ' · renewals stopped' : ''}`;
      if (t.state === 'blocked' && t.question) time = ` · default in ${left(t.question.deadline - state.now)}`;
      cur = `<span class="dot d-${t.state}"></span>${esc(t.key)} · ${esc(t.state.replace('_', ' '))}${time}`;
    }
    $('keybar').innerHTML = `<span class="cur">${cur}</span><span class="ks">${keysFor(t).map(([a, b]) => `<span><kbd>${a}</kbd>${b}</span>`).join('')}</span>`;
  }
  function renderKeysOverlay() {
    const rows = [['j / k', 'move between tasks'], ['[ / ]', 'previous / next stage'], ['Enter', 'open inspector'], ['Esc', 'cancel confirm, close inspector'],
      ['1–9', 'pick an option on the focused card'], ['g', 'step through the dispatch guards'], ['r', 'release a held task'], ['c', 'start claim'],
      ['o', 'preview first proof'], ['x', 'find the task in the room'], ['h', 'cycle host filter'], ['p', 'pause or resume dispatch'], ['/', 'message'], ['?', 'this list']];
    $('ov').innerHTML = `<div class="p">${rows.map(([a, b]) => `<div><kbd>${a}</kbd><span>${b}</span></div>`).join('')}</div>`;
  }

  /* ---------- actions (local stand-ins for runtime API calls) ---------- */
  function syncDag() { dag()?.update(state); }
  function renderAll(stick) { renderHeader(); renderDock(); renderFeed(stick); renderDrawer(); renderKeybar(); }
  function changed() { syncDag(); renderAll(); }

  function answer(key, value, auto) {
    const t = task(key);
    if (!t || t.state !== 'blocked' || !t.question) return;
    t.state = 'held'; t.detail = null; t.question = null;
    t.lease = { kind: 'first', seconds: 60, until: state.now + 60000, renewals: 0, renewalsStopped: false };
    events(key).push({ at: state.now, verb: 'progress', text: auto ? `default fired: ${value}` : `${state.viewer} answered: ${value}` });
    state.feed.push({ kind: 'receipt', at: state.now, key, text: auto ? `${key} proceeded with “${value}”` : `${state.viewer} answered ${key}: ${value}` });
    ui.focusCard = 0;
    changed();
  }
  function release(key) {
    const t = task(key);
    if (!t || t.state !== 'held') return;
    t.priorClaims = [...(t.priorClaims || []), { epoch: t.epoch, state: 'released', detail: 'released by the operator', heldMs: state.now - t.claimedAt }];
    t.state = 'ready'; t.lease = null; t.agent = null; t.host = null; t.flight = null; t.detail = null;
    events(key).push({ at: state.now, verb: 'lost', text: `released by ${state.viewer}` });
    state.feed.push({ kind: 'receipt', at: state.now, key, text: `${state.viewer} released ${key}` });
    changed();
  }
  function startClaim(key) {
    const t = task(key);
    if (!t || !(t.state === 'lost' || t.state === 'ready')) return;
    if (!state.policy.dispatchOn) { events(key).push({ at: state.now, verb: 'progress', text: 'start claim refused: dispatch is paused' }); changed(); return; }
    if (t.state === 'lost') t.priorClaims = [...(t.priorClaims || []), { epoch: t.epoch, state: 'lost', detail: t.detail || 'lost', heldMs: (t.lostAt || state.now) - (t.claimedAt || state.now) }];
    t.state = 'claiming'; t.epoch = (t.epoch || 0) + 1; t.claimedAt = state.now; t.promotedBy = state.viewer; t.detail = null;
    t.lease = { kind: 'first', seconds: 60, until: state.now + 60000, renewals: 0, renewalsStopped: false };
    t.claimingSince = state.now;
    events(key).push({ at: state.now, verb: 'claim', text: `claimed · epoch ${t.epoch} · promoted by ${state.viewer}` });
    state.feed.push({ kind: 'receipt', at: state.now, key, text: `${state.viewer} started a claim on ${key}` });
    changed();
  }
  function act(name) {
    const k = ui.drawer;
    if (name === 'cancel') { ui.confirm = null; renderDrawer(); return; }
    if (name === 'release' || name === 'claim') {
      if (ui.confirm !== name) { ui.confirm = name; renderDrawer(); return; }
      ui.confirm = null; name === 'release' ? release(k) : startClaim(k); return;
    }
  }
  function togglePause() { state.policy.dispatchOn = !state.policy.dispatchOn; changed(); }
  function setHost(name) { ui.hostFilter = name; dag()?.filterHost(name); renderHeader(); }
  function findInRoom(key) {
    const el = $('res-' + key) || $('amb-' + key) || [...$('feed').querySelectorAll(`[data-open="${key}"]`)][0];
    if (!el) return;
    ui.flash = el.id || null;
    el.scrollIntoView({ block: 'center' }); el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }
  function setHash(key) {
    const n = stageOf(key);
    history.replaceState(null, '', key ? `#stage-${n}/${key}` : location.pathname + location.search);
  }

  /* ---------- public: drawer ---------- */
  function openDrawer(key) {
    if (!task(key)) return;
    if (ui.drawer !== key) { ui.step = undefined; ui.preview = null; ui.moreText = false; }
    ui.drawer = key; ui.confirm = null;
    dag()?.focus(key);
    setHash(key);
    if (matchMedia('(max-width: 900px)').matches) $('tasksCol').classList.add('sheet');
    renderDrawer(); renderKeybar();
  }
  function closeDrawer() {
    ui.drawer = null; ui.confirm = null; ui.preview = null; ui.step = undefined;
    setHash(null); renderDrawer(); renderKeybar();
  }
  function openFromHash() {
    const m = location.hash.match(/^#stage-\d+\/(.+)$/);
    if (m && task(decodeURIComponent(m[1]))) openDrawer(decodeURIComponent(m[1]));
  }

  /* ---------- events ---------- */
  root.addEventListener('click', (e) => {
    const g = (s) => e.target.closest(s);
    let el;
    if ((el = g('[data-answer]'))) {
      const t = task(el.dataset.answer);
      const v = el.dataset.free ? ($('freeAns')?.value || '').trim() : t?.question?.options[+el.dataset.i];
      if (v) answer(el.dataset.answer, v);
      return;
    }
    if ((el = g('[data-trail-step]'))) { const i = +el.dataset.trailStep; ui.step = ui.step === i ? undefined : i; return renderDrawer(); }
    if ((el = g('[data-proof]'))) { e.stopPropagation(); openDrawer(el.dataset.proof); ui.preview = { key: el.dataset.proof, file: el.dataset.file }; renderDrawer(); return; }
    if ((el = g('[data-act]'))) {
      const a = el.dataset.act;
      if (a === 'pause') return togglePause();
      if (a === 'sheet') return $('tasksCol').classList.toggle('sheet');
      if (a === 'keys') { renderKeysOverlay(); $('ov').classList.add('on'); return; }
      if (a === 'close') return closeDrawer();
      if (a === 'more-cards') { ui.showAllCards = true; return renderDock(); }
      if (a === 'more-text') { ui.moreText = true; return renderDrawer(); }
      return act(a);
    }
    if ((el = g('[data-amb]'))) {
      if (g('[data-open]') && g('[data-open]') !== el) return openDrawer(g('[data-open]').dataset.open);
      const k = el.dataset.amb; ui.expanded.has(k) ? ui.expanded.delete(k) : ui.expanded.add(k);
      return renderFeed(false);
    }
    if ((el = g('[data-open]'))) return openDrawer(el.dataset.open);
    if ((el = g('[data-host]'))) return setHost(ui.hostFilter === el.dataset.host ? null : el.dataset.host);
  });
  document.getElementById('ov')?.addEventListener('click', () => $('ov').classList.remove('on'));

  $('composer').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const v = e.target.value.trim();
      if (!v) return;
      state.feed.push({ kind: 'human', at: state.now, who: state.viewer, text: v });
      e.target.value = '';
      renderFeed(true);
    }
    if (e.key === 'Escape') e.target.blur();
  });

  function onKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest && e.target.closest('input, textarea, [contenteditable]')) return;
    const d = dag();
    const k = e.key;
    const ov = $('ov');
    if (ov.classList.contains('on') && k !== '?') { if (k === 'Escape') ov.classList.remove('on'); return; }
    const focusedKey = current();
    const t = focusedKey && task(focusedKey);
    const handled = () => e.preventDefault();

    if (k === 'j' || k === 'k') {
      const key = d?.move(k === 'j' ? 1 : -1);
      if (key && ui.drawer) openDrawer(key); else renderKeybar();
      return handled();
    }
    if (k === '[' || k === ']') {
      const key = d?.stage(k === ']' ? 1 : -1);
      if (key && ui.drawer) openDrawer(key); else renderKeybar();
      return handled();
    }
    if (k === 'Enter') { const key = d?.focused(); if (key) openDrawer(key); return handled(); }
    if (k === 'Escape') {
      if (ui.confirm) { ui.confirm = null; renderDrawer(); }
      else if (ui.drawer) closeDrawer();
      else $('tasksCol').classList.remove('sheet');
      return handled();
    }
    if (/^[1-9]$/.test(k)) {
      const target = (t && t.state === 'blocked' && t.question && ui.drawer === t.key) ? t : openCards()[ui.focusCard];
      const v = target?.question?.options[+k - 1];
      if (v) answer(target.key, v);
      return handled();
    }
    if (k === 'g' && ui.drawer && t?.trail) { ui.step = ui.step === undefined ? 0 : (ui.step + 1) % t.trail.length; renderDrawer(); return handled(); }
    if (k === 'r' && t?.state === 'held') { if (!ui.drawer) openDrawer(t.key); act('release'); return handled(); }
    if (k === 'c' && t && (t.state === 'lost' || t.state === 'ready')) { if (!ui.drawer) openDrawer(t.key); act('claim'); return handled(); }
    if (k === 'o' && t?.proof?.length) { openDrawer(t.key); ui.preview = { key: t.key, file: t.proof[0].name }; renderDrawer(); return handled(); }
    if (k === 'x' && t) { findInRoom(t.key); return handled(); }
    if (k === 'h') {
      const names = [null, ...state.hosts.map((h) => h.name)];
      setHost(names[(names.indexOf(ui.hostFilter) + 1) % names.length]);
      return handled();
    }
    if (k === 'p') { togglePause(); return handled(); }
    if (k === '/') { $('composer').focus(); return handled(); }
    if (k === '?') { renderKeysOverlay(); ov.classList.toggle('on'); return handled(); }
  }
  document.addEventListener('keydown', onKey);
  addEventListener('hashchange', openFromHash);

  /* ---------- clock-driven runtime model ---------- */
  function tick(now) {
    state.now = now;
    let dirty = false;
    for (const t of state.tasks) {
      if (t.state === 'claiming' && t.claimingSince !== undefined && now - t.claimingSince >= 2000) {
        t.state = 'held'; delete t.claimingSince;
        events(t.key).push({ at: now, verb: 'accept', text: 'ask accepted' }); dirty = true;
      }
      if (t.state === 'held' && t.lease && now >= t.lease.until) {
        if (t.lease.renewalsStopped) {
          t.state = 'lost'; t.detail = 'lease expired'; t.lostAt = now; t.lease = null;
          // The chain stops at the first skip, so steps after first-claim did not run this time.
          if (t.trail) {
            const at = t.trail.findIndex((s) => s.step === 'guard:first-claim');
            if (at >= 0) t.trail = [...t.trail.slice(0, at), { ...t.trail[at], outcome: 'skip', reason: `the board has seen it claimed (epoch ${t.epoch}); after any claim the operator decides` }];
          }
          events(t.key).push({ at: now, verb: 'lost', text: 'lease expired' });
          state.feed.push({ kind: 'lost', at: now, key: t.key, text: `lost · lease expired${t.host ? ' · renewals stopped on ' + t.host : ''}` });
        } else {
          t.lease = { ...t.lease, kind: 'renewed', seconds: 300, until: now + 300000, renewals: t.lease.renewals + 1 };
          events(t.key).push({ at: now, verb: 'renew', text: 'renewed · 300s' });
        }
        dirty = true;
      }
      if (t.state === 'blocked' && t.question && now >= t.question.deadline) { answer(t.key, t.question.default, true); dirty = false; }
    }
    if (dirty) { changed(); return; }
    // Clocks only; no full re-render.
    root.querySelectorAll('[data-run]').forEach((el) => { const x = task(el.dataset.run); if (x?.claimedAt) el.textContent = dur(now - x.claimedAt); });
    root.querySelectorAll('[data-deadline]').forEach((el) => { const x = task(el.dataset.deadline); if (x?.question) el.textContent = `Proceeds with “${x.question.default}” in ${left(x.question.deadline - now)}`; });
    const dt = ui.drawer && task(ui.drawer);
    if (dt && dt.lease && dt.state !== 'blocked') {
      const m = $('dwB').querySelector('[data-dmeter]');
      if (m) m.innerHTML = meterHTML(dt, now);
    }
    renderKeybar();
  }

  function update(next) { state = next; renderAll(); }

  renderAll(true);
  return {
    update, tick, openDrawer, closeDrawer,
    // Called by index.html once mountDagPanel has returned, so deep links can focus a row.
    ready() { if (ui.hostFilter) dag()?.filterHost(ui.hostFilter); openFromHash(); renderKeybar(); },
  };
}

// dag-panel.js — Module 1 of the Round 3 contract (blessed-design.md, "Module 1").
// Draws only the Tasks column: stage headers, fixed-height task rows, lease meters,
// and the dispatch trail markup the drawer embeds. No key listeners on the document,
// no timers, no network, no Date.now() or Math.random(). Time comes from state.now / tick(now).

const STYLE_ID = 'dag-panel-style';
const DAG_CSS = `
.dag,.dag-trail{--dg-ink:var(--ink,#F4F1E8);--dg-ink2:var(--ink2,rgba(244,241,232,.62));--dg-ink3:var(--ink3,rgba(244,241,232,.38));
  --dg-hair:var(--hair,rgba(244,241,232,.12));--dg-hair2:var(--hair2,rgba(244,241,232,.24));
  --dg-amber:var(--amber,#E0A33A);--dg-red:var(--red,#E5484D);--dg-green:var(--green,#46A758);
  --dg-ui:var(--ui,Inter,-apple-system,system-ui,sans-serif);--dg-mono:var(--mono,"IBM Plex Mono",ui-monospace,Menlo,monospace);
  color:var(--dg-ink)}
.dag{font:13px/1.4 var(--dg-ui);height:100%;overflow:auto}
.dag *{box-sizing:border-box}
.dag button,.dag-trail button{font:inherit;color:inherit;background:none;border:0;border-radius:0;cursor:pointer;text-align:left;padding:0;margin:0;-webkit-appearance:none;appearance:none}
.dag-stage{border-bottom:1px solid var(--dg-hair)}
.dag .dag-sh{display:flex;align-items:center;gap:8px;width:100%;height:36px;padding:0 18px;font-size:12px;color:var(--dg-ink2)}
.dag-sh .n{font-weight:600;color:var(--dg-ink2)}
.dag-stage.active .dag-sh .n{color:var(--dg-ink)}
.dag-sh .lbl{font-family:var(--dg-mono);color:var(--dg-ink3)}
.dag-sh .kind{font-family:var(--dg-mono);color:var(--dg-ink2)}
.dag-sh .r{margin-left:auto;font-family:var(--dg-mono);color:var(--dg-ink3)}
.dag-sh .tw{font-family:var(--dg-mono);color:var(--dg-ink3);width:10px;text-align:center}
.dag .dag-row{display:grid;grid-template-columns:8px minmax(0,1fr) 58px 120px 54px;column-gap:10px;align-items:center;
  width:100%;height:40px;padding:0 18px;border-top:1px solid var(--dg-hair)}
.dag .dag-row.tall{height:58px;grid-template-rows:40px 18px;align-content:start}
.dag-row:hover{background:rgba(244,241,232,.02)}
.dag-row.focus{box-shadow:inset 0 0 0 1px var(--dg-hair2)}
.dag-row.dim{opacity:.38}
.dag-row .tt{min-width:0}
.dag-row .ti{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500}
.dag-row .who{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:12px var(--dg-mono);color:var(--dg-ink3);margin-top:1px}
.dag-row .role{font:12px var(--dg-mono);color:var(--dg-ink3)}
.dag-row .el{font:12px var(--dg-mono);color:var(--dg-ink2);text-align:right}
.dag-row .sub{grid-column:2/6;font:12px var(--dg-mono);color:var(--dg-ink3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;align-self:start}
.dag-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:0 0 8px}
.dag-dot.s-settled{background:var(--dg-green)}
.dag-dot.s-blocked,.dag-dot.s-claim_unknown{background:var(--dg-amber)}
.dag-dot.s-lost,.dag-dot.s-failed{background:var(--dg-red)}
.dag-dot.s-held,.dag-dot.s-settling,.dag-dot.s-claiming{background:var(--dg-ink)}
.dag-dot.s-claiming{animation:dag-pulse 1.2s infinite}
.dag-dot.s-ready,.dag-dot.s-waiting{border:1px solid var(--dg-ink)}
@keyframes dag-pulse{50%{opacity:.3}}
.dag-meter{display:flex;flex-direction:column;gap:3px;font:12px var(--dg-mono);color:var(--dg-ink2);white-space:nowrap;overflow:hidden}
.dag-meter .bar{width:72px;height:1px;background:var(--dg-hair2);position:relative}
.dag-meter .bar i{position:absolute;left:0;top:-1px;height:3px;background:var(--dg-ink)}
.dag-meter .t{overflow:hidden;text-overflow:ellipsis}
.dag-meter.amber .t{color:var(--dg-amber)} .dag-meter.red .t{color:var(--dg-red)} .dag-meter.green .t{color:var(--dg-green)}
.dag-meter.quiet .t{color:var(--dg-ink3)}
.dag-trail{font:12px/1.5 var(--dg-mono)}
.dag-trail .dag-step{display:grid;text-align:left;grid-template-columns:42px minmax(0,1fr);column-gap:8px;width:100%;padding:6px 8px;border-top:1px solid var(--dg-hair);font:inherit}
.dag-step:first-child{border-top:0}
.dag-trail .dag-step.open{box-shadow:inset 0 0 0 1px var(--dg-hair2)}
.dag-step .o{color:var(--dg-ink2)} .dag-step .o.skip{color:var(--dg-amber)} .dag-step .o.claim{color:var(--dg-green)}
.dag-step .nm{color:var(--dg-ink)}
.dag-step .rs{grid-column:2;color:var(--dg-ink2)}
.dag-step .ex{grid-column:2;font:12px/1.45 var(--dg-ui);color:var(--dg-ink3);margin-top:3px}
.dag-step .tr{grid-column:2;color:var(--dg-ink3);margin-top:2px}
.dag-trail .sum{display:flex;gap:6px;margin-bottom:8px}
.dag-trail .sum span{border:1px solid var(--dg-hair2);padding:1px 6px;color:var(--dg-ink2)}
`;

// One line per guard, naming the trust.* setting that widens it (blessed-design.md, Module 1).
export const GUARDS = {
  'guard:not-synced': { short: 'origin', explain: 'The origin is Scout or the Board, not a Slack, GitHub or Linear sync.', trust: 'trust.synced admits a named sync key.' },
  'guard:operator-authored': { short: 'author', explain: 'The operator wrote the task, as themselves or as Scout.', trust: 'trust.authors widens it to an allowlist or anyone.' },
  'guard:first-claim': { short: 'epoch', explain: 'The board shows epoch 0, or the last epoch Scout held.', trust: 'trust.anyEpoch admits a task another worker let go.' },
};
const STEP_NOTES = {
  resolve: 'Reads the role the task is for.',
  match: 'Keeps a task the operator planned through Scout, with the plan label.',
  pick: 'Chooses one registered agent for the role.',
};

const RANK = { lost: 0, failed: 0, blocked: 1, claim_unknown: 1, claiming: 2, held: 3, settling: 3, ready: 4, waiting: 5, settled: 6 };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cleanTitle = (t) => String(t ?? '').replace(/^\s*(Judge\s+)?Round\s+\d+\s*·\s*/i, (m, judge) => (judge ? 'Judge · ' : ''));
const dur = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};
const short = (agent) => (agent ? String(agent).split('.')[0] : '');

/** Stage depth from needs: no needs = 1, else 1 + deepest dependency. Unknown needs count as depth 0. */
export function stagesOf(tasks) {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const memo = new Map();
  const depth = (key, seen = new Set()) => {
    if (memo.has(key)) return memo.get(key);
    const t = byKey.get(key);
    if (!t || seen.has(key)) return 0;
    seen.add(key);
    const d = t.needs && t.needs.length ? 1 + Math.max(...t.needs.map((n) => depth(n, seen))) : 1;
    memo.set(key, d);
    return d;
  };
  const groups = new Map();
  for (const t of tasks) {
    const d = depth(t.key);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(t);
  }
  return [...groups.keys()].sort((a, b) => a - b).map((n) => {
    const ts = groups.get(n);
    const needs = [...new Set(ts.flatMap((t) => t.needs || []))];
    const worst = ts.reduce((w, t) => ((RANK[t.state] ?? 9) < (RANK[w] ?? 9) ? t.state : w), 'settled');
    return {
      n,
      label: ts[0].round || `Stage ${n}`,
      kind: ts.length > 1 ? 'fan-out' : (ts[0].needs || []).length > 1 ? 'fan-in' : 'single',
      keys: ts.map((t) => t.key),
      worst,
      needsMet: needs.filter((k) => byKey.get(k)?.state === 'settled').length,
      needsTotal: needs.length,
    };
  });
}

/** The 72px lease bar plus its label. Maps 1:1 to custody state. */
export function meterHTML(task, now) {
  const s = task.state;
  const label = (cls, text, bar = '') => `<span class="dag-meter ${cls}" data-meter="${esc(task.key)}">${bar}<span class="t">${esc(text)}</span></span>`;
  const emptyBar = '<span class="bar"></span>';
  switch (s) {
    case 'held': {
      const l = task.lease;
      if (!l) return label('quiet', 'lease not recorded', emptyBar);
      if (l.renewalsStopped) return label('amber', 'renewals stopped', emptyBar);
      const left = Math.max(0, l.until - now);
      const w = Math.min(72, (left / (l.seconds * 1000)) * 72);
      return label('', `${dur(left)} ${l.kind === 'first' ? 'first' : 'renewed'}`, `<span class="bar"><i style="width:${w.toFixed(1)}px"></i></span>`);
    }
    case 'claiming': return label('', 'claiming', emptyBar);
    case 'claim_unknown': return label('amber', 'answer lost');
    case 'blocked': return label('amber', `asking ${task.question?.asked ?? 'arach'}`);
    case 'settling': return label('', 'settling');
    case 'settled': return label('green', 'settled');
    case 'lost': return label('red', task.detail || 'lost');
    case 'failed': return label('red', task.detail ? `failed · ${task.detail}` : 'failed');
    case 'ready': return label('quiet', 'ready');
    default: return label('quiet', '');
  }
}

/** Dispatch trail in configured chain order. `step` expands that step's explainer. Each step is a button with data-trail-step. */
export function trailHTML(task, { step } = {}) {
  if (!task.trail || !task.trail.length) return '';
  const guards = task.trail.filter((t) => GUARDS[t.step]);
  const sum = guards.length
    ? `<div class="sum">${guards.map((g) => `<span>${esc(GUARDS[g.step].short)} ${g.outcome === 'skip' ? 'skip' : 'pass'}</span>`).join('')}</div>`
    : '';
  const rows = task.trail.map((t, i) => {
    const g = GUARDS[t.step];
    const open = i === step;
    const explain = open ? (g ? `<span class="ex">${esc(g.explain)}</span><span class="tr">${esc(g.trust)}</span>` : STEP_NOTES[t.step] ? `<span class="ex">${esc(STEP_NOTES[t.step])}</span>` : '') : '';
    return `<button type="button" class="dag-step${open ? ' open' : ''}" data-trail-step="${i}" aria-expanded="${open}">`
      + `<span class="o ${esc(t.outcome)}">${esc(t.outcome)}</span><span class="nm">${esc(t.step)}</span>`
      + `<span class="rs">${esc(t.reason)}</span>${explain}</button>`;
  }).join('');
  return `<div class="dag-trail" data-trail="${esc(task.key)}">${sum}${rows}</div>`;
}

/**
 * Optional helper for the drawer: render the trail into `el` and make steps clickable.
 * Clicking a step expands its explainer; clicking it again collapses it. Returns { step(i), destroy() }.
 */
export function bindTrail(el, task, { step } = {}) {
  let cur = step;
  const draw = () => { el.innerHTML = trailHTML(task, { step: cur }); };
  const onClick = (e) => {
    const b = e.target.closest('[data-trail-step]');
    if (!b || !el.contains(b)) return;
    const i = Number(b.dataset.trailStep);
    cur = cur === i ? undefined : i;
    draw();
  };
  el.addEventListener('click', onClick);
  draw();
  return {
    step(i) { cur = i; draw(); return cur; },
    destroy() { el.removeEventListener('click', onClick); },
  };
}

function elapsed(task, now) {
  if (task.state === 'settled' && task.claimedAt != null && task.settledAt != null) return dur(task.settledAt - task.claimedAt);
  if (['held', 'claiming', 'blocked', 'settling', 'claim_unknown'].includes(task.state) && task.claimedAt != null) return dur(now - task.claimedAt);
  return '';
}

export function mountDagPanel(container, state, onSelectTask) {
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = DAG_CSS;
    document.head.appendChild(st);
  }
  let cur = state;
  let now = state.now;
  let focusKey = null;
  let host = null;
  const expanded = new Set();
  const touched = new Set(); // stages the user opened or closed; their choice wins over the default
  const root = document.createElement('div');
  root.className = 'dag';
  root.setAttribute('role', 'tree');
  container.appendChild(root);

  const byKey = () => new Map(cur.tasks.map((t) => [t.key, t]));
  const stageOfKey = (key) => stagesOf(cur.tasks).find((s) => s.keys.includes(key));
  const isOpen = (s) => (touched.has(s.n) ? expanded.has(s.n) : s.worst !== 'settled');

  function rowHTML(t, map) {
    const unmet = (t.needs || []).filter((n) => map.get(n)?.state !== 'settled');
    const sub = (t.needs || []).length > 1 ? `after ${t.needs.join(', ')}` : unmet.length ? `waiting on ${unmet.join(', ')}` : '';
    const holder = t.agent ? `${short(t.agent)}${t.host ? ` @ ${t.host}` : ''}` : '';
    const dim = host && t.host !== host ? ' dim' : '';
    return `<button type="button" role="treeitem" class="dag-row${sub ? ' tall' : ''}${t.key === focusKey ? ' focus' : ''}${dim}" data-key="${esc(t.key)}" title="${esc(cleanTitle(t.title))}">`
      + `<span class="dag-dot s-${esc(t.state)}"></span>`
      + `<span class="tt"><span class="ti">${esc(cleanTitle(t.title))}</span>${holder ? `<span class="who">${esc(holder)}</span>` : ''}</span>`
      + `<span class="role">${esc(t.role)}</span>`
      + meterHTML(t, now)
      + `<span class="el" data-el="${esc(t.key)}">${esc(elapsed(t, now))}</span>`
      + (sub ? `<span class="sub">${esc(sub)}</span>` : '')
      + `</button>`;
  }

  function render() {
    const scroll = root.scrollTop;
    const map = byKey();
    const activeN = focusKey ? stageOfKey(focusKey)?.n : null;
    root.innerHTML = stagesOf(cur.tasks).map((s) => {
      const open = isOpen(s);
      const right = s.needsTotal ? `${s.needsMet}/${s.needsTotal} needs` : `${s.keys.length}`;
      const kind = s.kind === 'single' ? '' : ` · <span class="kind">${s.kind}</span>`;
      return `<div class="dag-stage${s.n === activeN ? ' active' : ''}" data-stage="${s.n}" id="stage-${s.n}">`
        + `<button type="button" class="dag-sh" data-stage-toggle="${s.n}" aria-expanded="${open}">`
        + `<span class="dag-dot s-${esc(s.worst)}"></span><span class="n">Stage ${s.n}</span>`
        + `<span class="lbl">· ${esc(s.label)}</span>${kind}<span class="r">${esc(right)}</span><span class="tw">${open ? '−' : '+'}</span></button>`
        + (open ? s.keys.map((k) => rowHTML(map.get(k), map)).join('') : '')
        + `</div>`;
    }).join('');
    root.scrollTop = scroll;
  }

  function visibleKeys() {
    return stagesOf(cur.tasks).filter(isOpen).flatMap((s) => s.keys);
  }

  function setFocus(key) {
    if (!key || !byKey().has(key)) return focusKey;
    focusKey = key;
    const s = stageOfKey(key);
    if (s && !isOpen(s)) { touched.add(s.n); expanded.add(s.n); }
    render();
    root.querySelector(`.dag-row[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' });
    return focusKey;
  }

  function onClick(e) {
    const tog = e.target.closest('[data-stage-toggle]');
    if (tog) {
      const n = Number(tog.dataset.stageToggle);
      const s = stagesOf(cur.tasks).find((x) => x.n === n);
      const open = isOpen(s);
      touched.add(n);
      if (open) expanded.delete(n); else expanded.add(n);
      render();
      return;
    }
    const row = e.target.closest('.dag-row');
    if (row) {
      setFocus(row.dataset.key);
      onSelectTask?.(row.dataset.key);
    }
  }
  root.addEventListener('click', onClick);
  render();

  return {
    update(next) { cur = next; now = next.now ?? now; if (focusKey && !byKey().has(focusKey)) focusKey = null; render(); },
    tick(t) {
      now = t;
      const map = byKey();
      root.querySelectorAll('[data-meter]').forEach((el) => {
        const task = map.get(el.dataset.meter);
        if (task) el.outerHTML = meterHTML(task, now);
      });
      root.querySelectorAll('[data-el]').forEach((el) => {
        const task = map.get(el.dataset.el);
        if (task) el.textContent = elapsed(task, now);
      });
    },
    focus: setFocus,
    move(delta) {
      const keys = visibleKeys();
      if (!keys.length) return focusKey;
      const i = keys.indexOf(focusKey);
      const j = i < 0 ? (delta > 0 ? 0 : keys.length - 1) : Math.min(keys.length - 1, Math.max(0, i + delta));
      return setFocus(keys[j]);
    },
    stage(delta) {
      const stages = stagesOf(cur.tasks);
      const i = focusKey ? stages.findIndex((s) => s.keys.includes(focusKey)) : -1;
      const j = i < 0 ? (delta > 0 ? 0 : stages.length - 1) : Math.min(stages.length - 1, Math.max(0, i + delta));
      return setFocus(stages[j].keys[0]);
    },
    filterHost(name) { host = name || null; render(); },
    focused() { return focusKey; },
    destroy() { root.removeEventListener('click', onClick); root.remove(); },
  };
}

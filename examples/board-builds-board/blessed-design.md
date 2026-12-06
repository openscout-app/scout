# Blessed Design — Scout Board UI (Round 2 verdict)

Base: **Prototype B**, plus C's context key bar and guard stepping, and A's rule that a field
with no record reads `not recorded`. It implements `blessed-spec.md`. Where the two documents
disagree, this one wins.

## Scores

| | Layout | Inspector | Interaction | Honesty | Craft | **Total /10** |
| --- | --- | --- | --- | --- | --- | --- |
| **B · Split Room & Drawer** | 9 | 9 | 8 | 6 | 8 | **8.5** |
| **C · Keyboard Cockpit** | 7 | 6 | 9 | 8 | 6 | **7.0** |
| **A · DAG Ledger** | 7 | 5 | 6 | 9 | 5 | **6.0** |

All three load with zero console errors and zero network requests (checked in headless
Chrome at 1600×1000 and 860×1000). C is built on A's shell, so the two share A's flaws.

- **B wins.** It is the only prototype whose decision dock works: the card, options on
  `1`/`2`, and the deadline countdown. Its drawer sits below the header and holds a draining
  meter, the claim/renewal timeline, the trail with reasons, and flight. Its receipt keeps
  the struck-through lost claim from epoch 1, and its proof chip opens a line-numbered preview
  inside the drawer. Below 900px it shows a `Tasks` sheet toggle.
  **Flaws:** the dock overlaps the feed and clips the line under it. The agent names, hosts,
  human lines and trail reasons are made up. Titles truncate mid-word.
- **C's keeper:** a context key bar pinned to the bottom that shows the focused task and
  only the keys valid for its state. `g` steps through guards, each explaining itself, and
  `x` finds the task's line in the room.
  **Flaws:** a focused row grows a big `4:44` clock, so the layout jumps. The drawer covers
  the header. It dumps raw `labels` JSON and full task text with absolute paths. A settled
  task shows a confusing `skip pre-chain` trail. Below 900px there is no way to reach Tasks.
- **A's keeper:** it never invents a value.
  **Flaws:** that rule goes too far. The conversation shows `holder not recorded` as a
  message author, the drawer is mostly `not recorded` rows, and the receipt columns
  misalign.

## Layout (1440×900 reference; min 900 wide before the sheet)

```
┌ header 44 ─────────────────────────────────────────────────────────────────┐
│ General · scout/work  [swarm]  ◐ dispatch on  air-local·2  mini·1  …   ?   │
├ room 56% ───────────────────────────────┬ tasks 44% ───────────────────────┤
│ Decisions for you · 1      (dock)       │ ● Stage 1 · 1-spec · fan-out   3 │
│ ┌ card ─────────────────────────────┐   │ ● Stage 2 · 1-spec · fan-in  3/3 │
│ └───────────────────────────────────┘   │ ● Stage 3 · 2-prototypes …       │
│ feed (time order, ambient folds)        │   ○ row · row · row             │
│ composer                                │ … drawer 440 slides over here …  │
├ key bar 32 ─────────────────────────────┴──────────────────────────────────┤
│ proto-b · held · 4:18 left        j/k move  Enter inspect  r release  ?  │
└────────────────────────────────────────────────────────────────────────────┘
```

- **The dock is in flow, not an overlay.** It pushes the feed down and is capped at 3 cards
  (`+N more`). The feed scrolls by itself.
- **The drawer starts under the header and ends above the key bar.** It covers only the
  Tasks column and never the header or the room.
- **Rows have a fixed height** (40px, plus 18px for an `after …` / `waiting on …` line).
  Focus and selection change the hairline, never the height.
- **Titles drop the `Round N · ` prefix** because the stage header carries the round.
  Truncate with an ellipsis at the column edge. The drawer shows the full title.
- **Below 900px:** the Tasks column becomes a full-height sheet behind a header `Tasks`
  toggle. The dock and key bar stay. Host chips collapse to a count.

## Tokens

```css
--ground:#0B0B0D; --raised:#111114;
--ink:#F4F1E8; --ink2:rgba(244,241,232,.62); --ink3:rgba(244,241,232,.38);
--hair:rgba(244,241,232,.12); --hair2:rgba(244,241,232,.24);
--amber:#E0A33A; --red:#E5484D; --green:#46A758;      /* status dots + their labels only */
--ui:Inter,"SF Pro Text",-apple-system,system-ui,sans-serif;          /* 13/14px */
--mono:"IBM Plex Mono","SF Mono",ui-monospace,Menlo,monospace;         /* 12/13px records */
--prose:Newsreader,"Iowan Old Style",Charter,Georgia,serif;            /* 16/17px quoted prose */
```

- **Status dots (8px):**
  - `settled` green.
  - `blocked` and `claim_unknown` amber.
  - `lost` and `failed` red.
  - `held`, `settling` and `claiming` solid ink. `claiming` pulses at 1.2s, opacity only.
  - `ready` and `waiting` hollow ink.
  - Stage dot = the worst state in the stage (`lost` > `blocked` > `claiming` > `held` >
    `ready` > `waiting` > `settled`).
- **Hairlines:** 1px. `--hair` for dividers, `--hair2` for focus and selection. No radius
  above 4px, no shadows, gradients or left strips. Chips are a 1px `--hair2` outline with
  mono text, never filled.
- **Buttons:**
  - Only the primary action on a decision card or confirm is filled (ink on ground).
  - Everything else is an outline.
- **Motion:**
  - The drawer slides 160ms ease-out.
  - Meters update once per second.
  - Nothing else animates.

## Data honesty

- A `null` field renders `not recorded` (mono, `--ink3`) only where the field is part of a
  record: the receipt, custody or flight. Elsewhere it renders nothing.
- A message author is never `not recorded`. Use the task key.
- Labels render as `round 2-prototypes · group board-builds-board-v2`, never as JSON.
- Task text in the drawer is capped at 4 lines with `more`, with absolute paths shortened
  to the file name.
- A settled task with no recorded trail shows no Dispatch section.
- Seed data is modeled, so the composer footer reads `Prototype · data modeled on plan
  board-builds-board-v2`.
  - Allowed in the seed: values taken from this swarm's files.
  - Not allowed: human messages that never happened.

## Module contract (Round 3)

Two builders work in parallel. Neither imports from the other, except `index.html` and
`room-panel.js` importing `dag-panel.js`. Plain ES modules, no build step, no network, and no
globals besides `window.__board` (debug only).

### Shared state (owned by `room-panel.js`, read-only to `dag-panel.js`)

```js
/** @typedef {'waiting'|'ready'|'claiming'|'claim_unknown'|'held'|'blocked'|'settling'|'settled'|'lost'|'failed'} TaskState */
state = {
  board: 'General', channel: 'scout/work', plan: 'board-builds-board-v2',
  policy: { mode: 'swarm', relaxed: false, dispatchOn: true },
  hosts: [{ name: 'air-local', agents: 2, lastDeltaAt: 1764650181000 }],
  viewer: 'arach',
  now: 1764650370000,                      // ms; the shell advances it, panels never call Date.now()
  tasks: [{
    key: 'proto-b', title: 'Prototype B: Split Room & Review Drawer UI', round: '2-prototypes',
    role: 'builder', needs: ['judge-spec'], state: 'held',
    agent: 'openscout-agent' | null, host: 'air-local' | null, epoch: 1 | null,
    lease: { kind: 'first'|'renewed', seconds: 60|300, until: ms, renewals: 2, renewalsStopped: false } | null,
    claimedAt: ms|null, settledAt: ms|null, flight: 'flt-…'|null, promotedBy: 'arach'|null,
    detail: 'lease expired'|null,          // runtime detail text, unedited
    trail: [{ step: 'guard:not-synced', outcome: 'pass'|'skip'|'claim', reason: '…' }] | null,
    priorClaims: [{ epoch: 1, state: 'lost', detail: 'unanswered claim lapsed', heldMs: 60000 }],
    question: { asked: 'arach', text: '…', options: ['Real leases','Compress'], default: 'Real leases', deadline: ms } | null,
    result: '…'|null, proof: [{ name: 'spec-b-room.md', lines: 88, bytes: 5481 }], text: '…',
  }],
  feed: [{ kind: 'human'|'plan'|'result'|'fanin'|'amb'|'wait'|'receipt', at: ms, key?: 'proto-b', who?: 'arach', text?: '…' }],
  events: { 'proto-b': [{ at: ms, verb: 'claim'|'wake'|'accept'|'renew'|'progress'|'lost', text: '…' }] },
}
```

`stage` is **not** stored. `dag-panel.js` computes it from `needs` and exports the function.

### Module 1 — `final/dag-panel.js` (collab-dag)

```js
export function mountDagPanel(container, state, onSelectTask) → DagHandle
// DagHandle:
//   update(state)        re-render from new state; keep focus, scroll and expanded stages
//   tick(now)            refresh meters and clocks only (called every 1s); no full re-render
//   focus(key)           move the focus hairline to the row and scroll it into view
//   move(delta)          j/k: ±1 across stages, skipping collapsed ones; returns focused key
//   stage(delta)         [ / ]: jump to the first row of the prev/next stage; returns key
//   filterHost(name|null)
//   focused()            → key | null
//   destroy()
export function stagesOf(tasks) → [{ n, label, kind: 'single'|'fan-out'|'fan-in', keys, worst, needsMet, needsTotal }]
export function meterHTML(task, now) → string        // 72px bar + "4m 10s renewed" / "renewals stopped" / "answer lost"
export function trailHTML(task, { step } = {}) → string  // configured chain order; `step` index expands that guard's explainer
```

- It renders the whole Tasks column: stage headers (collapsible; settled stages start
  collapsed), rows, `after …` lines and the host filter dimming.
- It calls `onSelectTask(key)` on row click or `Enter`, and on nothing else. It never
  opens the drawer itself.
- `trailHTML` explains each guard in one line:
  - `not-synced`: the origin is Scout or the Board, not a Slack/GitHub/Linear sync.
  - `operator-authored`: the operator wrote the task.
  - `first-claim`: epoch 0, or the last epoch Scout held.
  - Each explanation names the `trust.*` setting that widens it.
- It does not listen for keys, set timers or `fetch`.

### Module 2 — `final/room-panel.js` + `final/index.html` (collab-room)

```js
export function createSeedState() → state            // this swarm's 3 rounds, modeled
export function mountRoom(root, state) → { update(state), tick(now), openDrawer(key), closeDrawer() }
```

- `index.html` holds the shell markup (header, room, tasks mount, drawer, key bar) and the
  tokens. It imports both modules, creates the state, calls
  `mountDagPanel(tasksEl, state, key => room.openDrawer(key))`, and runs **one**
  `setInterval(1000)`: `state.now += 1000; dag.tick(state.now); room.tick(state.now)`.
- `room-panel.js` owns:
  - The header and host chips. A chip click calls `dag.filterHost`.
  - The dock and decision cards, including the default firing into a receipt.
  - The feed, with ambient folds and expand-in-place.
  - The composer (posts a `human` feed item locally).
  - The drawer:
    - Live: Custody (`meterHTML` + events) → Dispatch (`trailHTML`) → Flight → Task.
    - Settled: prior claims struck → Receipt → proof preview → Flight.
  - Confirms for Release and Start claim. The outcome is written to the task and to the
    feed as a `receipt` line.
  - The key bar.
  - **All keyboard handling:**

| Key | Action |
| --- | --- |
| `j` / `k` | `dag.move(±1)` |
| `[` / `]` | `dag.stage(±1)` |
| `Enter` | `openDrawer(dag.focused())` |
| `Esc` | close drawer, or confirm |
| `1`–`9` | option on the focused card |
| `g` | next trail step (drawer open) |
| `r` | release (held) |
| `c` | start claim (ready or skipped) |
| `o` | first proof |
| `x` | scroll the room to the task's fold or result |
| `h` | cycle host filter |
| `p` | toggle dispatch |
| `/` | composer |
| `?` | key list |

  Keys are ignored while focus is in an input.
- Key bar: the focused task key, its state, its time left (mono), then only the keys valid
  for that state.
- Deep link `#stage-N/key` focuses the row and opens the drawer on load and on `hashchange`.

## Acceptance (final-ship checks these)

- `index.html` opened over `file://` and over `bunx serve final` shows zero console
  errors. ES modules need the second.
- Every state in the dot table appears at least once in the seed:
  - one `lost` prior claim
  - one `blocked` task with a question and a deadline
  - one `held` task with `renewalsStopped`
- Rows never change height. The drawer never covers the header. The dock never overlaps
  the feed.
- No `Date.now()` or `Math.random()` in either panel. No JSON or absolute paths on
  screen.

## Cut

- **From A:** `not recorded` used as a message author, and drawer sections that are all
  `not recorded` rows.
- **From B:** made-up human chatter, and the dock overlaying the feed.
- **From C:** the large in-row clock (it moves to the key bar), raw labels JSON, the full
  task text with paths, and the pre-chain "skip" shown on settled tasks.
- **Everywhere:** any second drawer or pane.

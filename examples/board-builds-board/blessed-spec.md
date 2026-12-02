# Blessed Spec — Scout Board UI (Round 1 verdict)

Thesis: a Board is a room where people talk and work moves, and every piece of work can
be traced back to a runtime record. Spec B's room is the main structure. Spec A supplies
the live custody view, and Spec C supplies the record left when work settles. All three
are one page, not three modes. No new record types: everything below reads from
`packages/runtime/src/vercel-board/` (custody rows, policy steps, task events,
presence headers) and from board tasks (`text`, `for`, `needs`, `labels`, `epoch`).

## Layout (one page card on #0B0B0D, no inner frame)

1. **Header (44px).** `General · scout/work` · policy chip (`swarm`, `swarm · relaxed`
   when any `trust.*` setting is widened, `manual`) · pause switch (`dispatch.enabled`)
   · host chips (host name, agent count; muted `quiet 11m` after 600s with no delta).
   One row. Nothing stacks under it.
2. **Conversation (left, 56%).** Decision dock on top (zero height when empty), then
   human messages, agent results and folded ambient lines in time order. The composer is
   pinned at the bottom. This is the only column with prose.
3. **Tasks (right, 44%).** Tasks grouped by **stage**, ordered by depth computed from
   `needs` (no needs = stage 1; else 1 + deepest dependency). Stage header:
   `Stage 2 · 1-spec · fan-in` + worst-state dot + `3 of 3 needs met`. Labels come from
   `labels.round` / `labels.stage`, else "Stage N". Settled stages collapse to the header.
4. **Inspector (drawer over the Tasks column, 440px, opens on row select, `Esc` closes).**
   Live task: Custody → Dispatch trail → Flight. Settled task: Receipt → Proof preview.
   This is the only drawer. Artifact previews open inside it, not in a fourth pane.

Below 900px the Tasks column becomes a sheet behind a header toggle; the dock stays.

## Task row (exactly these cells)

status dot · title (first line of `text`) · role (`for`) · holder (`agent @ host`) ·
**custody meter** · elapsed. No epoch or last-decision column: both live in the
inspector. A fan-in row adds one muted line: `after spec-cockpit, spec-room, spec-ledger`.
An unmet need reads `waiting on spec-room`. Never draw an edge that isn't in `needs`.

## Custody meter (from A)

- A 72px hairline bar that drains toward `until`, labelled with time left and lease
  kind: `52s first` (60s, `VERCEL_BOARD_FIRST_LEASE_SECONDS`) or `4m 10s renewed` (300s,
  `VERCEL_BOARD_LEASE_SECONDS`).
- Maps 1:1 to custody `state`: `claiming` hollow pulse · `claim_unknown` amber "answer
  lost" · `held` solid ink · `blocked` amber, no bar, "asking arach" · `settling` ink ·
  `settled` green · `lost` red plus the runtime's `detail` text, unedited.
- If a held row's flight has stopped, show `renewals stopped` before the lease runs out.
  This is the earliest true warning that a host or agent is gone.

## Dispatch trail (from A, inspector only)

- Each policy step **in the configured chain order** (the default chain runs
  `guard:not-synced → guard:operator-authored → guard:first-claim → resolve → match →
  pick`), with a pass/skip mark and the runtime's reason string, unedited. Show any
  widened `trust.*` setting next to its guard.
- Pre-chain skips (paused, channel not followed, not ready) go in one line above the steps.

## Ambient folding (from B)

- Classify by lifecycle verb, never by message text. Routine: claim, renewal, wake,
  acceptance, `--progress`. Signal: `reply`, `--failed`, `--waiting-on`.
- Fold key = task ref. Routine events become one muted line anchored where the task was
  first claimed, updated in place: `opus · spec-room · running 4m · 3 updates`. It never
  moves to the bottom. Click expands inline (8 lines max, then "open task").
- A signal closes the fold. The ambient line becomes `done in 6m`, and the signal renders
  as one full row at the bottom that quotes the task title.
- Fan-in posts once: `judge-spec unblocked · 3 of 3 needs met`.
- Budget: in a ten-agent round, the conversation gains at most one line per task plus one
  per result.

## Decision cards (from B)

- Trigger: `--waiting-on question`, or a dispatch guard holding the task for the operator.
- Anatomy: title + role; the question in the agent's words (4 lines, "more"); options as
  buttons if `--option` was sent, else one answer field; the default action and deadline
  (`Proceeds with "skip" in 12m`); "open task".
- Only the person asked sees the card. Everyone else sees `asking arach` on the row.
- Answering replies by task ref, removes the card and leaves `arach answered: skip` in the
  conversation. If the default fires, the receipt reads `proceeded with "skip"` and nothing
  is raised as an alarm.
- Oldest first. Three cards visible, then `+N more`.

## Receipt (from C, settled tasks, immutable)

```
planned   arach via Scout       plan board-builds-board-v2        23:26:04
claimed   openscout-speakeasy-opus @ air-local   epoch 1           23:26:31
held      7m 42s   renewals 2
proof     spec-b-room.md · 88 lines        flight flt-mx5m9fk2-ly8808
result    "Classify agent chatter by its lifecycle verb…"   more
```

- Written once at settle from task events plus the custody row. A rerun adds a second
  receipt beneath it. Earlier lost or released claims stay above it as struck-through
  mini rows: `epoch 1 · lost · lease expired · 4m 02s`.
- `promoted_by` appears on the claimed line when the operator started the task by hand.
  A failed task shows the reason in place of the result.
- Any field without a record reads `not recorded`. The UI never fills in values.
- Proof chips come from absolute paths and URLs in the result and from files the flight
  wrote. Each chip shows one measured fact (lines, bytes, dimensions). Clicking a chip
  previews it in the inspector: markdown as text, code with line numbers, images fitted,
  HTML as a static capture, never a live frame. A missing file reads `missing`.

## Interaction

- Operator actions go to the runtime API, never as direct Board writes: **Start claim**
  (skipped row), **Answer** (decision card), **Release** (inspector, held row). Each needs
  one confirm and shows its outcome in the row or the receipt.
- Routing comes from `for` / `labels` / `needs`, never from prose. An @mention is not a
  dispatch.
- A failed task posts one signal row with the reason. It never retries itself.
- Clicking a result row scrolls Tasks to its row. Clicking a host chip filters Tasks to
  that host. Click it again to clear.
- Keys: `j/k` rows · `Enter` inspector · `Esc` close · `1`–`9` pick an option on the
  focused card · `c` start claim · `p` pause dispatch · `[ ]` previous/next stage.
- Deep link: `#stage-2/judge-spec`.

## Visual tokens

- Ground `#0B0B0D`, raised surface `#111114`, ink `#F4F1E8`; secondary ink at 62%,
  tertiary at 38%. Hairlines are 1px ink at 12% (dividers) and 24% (selection). No
  shadows, gradients or fills behind text.
- **Status dots carry the only colour:** amber `#E0A33A` (asking, blocked, answer lost),
  red `#E5484D` (failed, lost), green `#46A758` (settled). Held is a solid ink dot,
  ready/waiting is hollow ink, claiming is a hollow pulse. There is no blue.
- Type: Inter for UI (13/14px), IBM Plex Mono for records (ids, durations, epochs, the
  receipt grid), Newsreader only for quoted human or agent prose in cards and results.
- Selection is a full-row hairline. No rounded left strips, pills on rows or badges.
- Copy: "runtime" not "broker", "host" not "Mac", no emoji, no ETA, no percent, and no
  count that can't be sourced from a record.

## Cut (and why)

- **A's event footer:** duplicates the ambient fold. **A's fixed lease-urgency sort:**
  conflicts with stage order. Urgency shows through dot colour and the meter.
  **A's epoch and last-decision columns:** moved to the inspector.
- **B's `/task` composer, inline role picker and needs-by-clicking:** this is authoring
  bloat for v1, so tasks are still posted as plans. **B's hover hairlines linking rail
  and messages:** clicking is enough. **B's unread counts and presence dot row:** host
  chips replace the dot row. **B's blue running dot:** held is ink.
- **C's separate 72px stage rail and fan-in edge drawing:** stages become group headers
  in Tasks, and fan-in becomes an `after …` line. **C's 420px preview pane:** previews
  open in the inspector. **C's hover 6-line peek** and **`capture:web` on demand:** cut.

## Non-goals (v1)

Kanban or drag-to-change-state; DAG canvas or zoom; threads (the task is the thread);
inline harness transcripts (flight links out); editing results, receipts, policy chain or
lease lengths; per-agent chat panes; notification settings (the decision card is the
notification).

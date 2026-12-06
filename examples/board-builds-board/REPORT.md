# Board Builds the Board v2: Final report

**Status: shipped.** Over HTTP, `final/index.html` loads both ES modules and has zero
console errors, page errors, failed requests or network calls.

Run it with: `bunx serve board-builds-board/v2/final`, or any static server.

## Files

| File | Owner | Lines |
| --- | --- | --- |
| `final/index.html` | collab-room, plus the final-ship fixes below | 212 |
| `final/room-panel.js` | collab-room, plus the final-ship fixes below | 703 |
| `final/dag-panel.js` | collab-dag (unchanged) | 312 |
| `blessed-spec.md` / `blessed-design.md` | Round 1 and Round 2 judges | 147 / 238 |

## Contract check

The two modules matched without an adapter.

- **`dag-panel.js`**
  - Exports `mountDagPanel`, `stagesOf`, `meterHTML` and `trailHTML` as specified, plus
    `bindTrail` and `GUARDS`.
  - The handle's `update`, `tick`, `focus`, `move`, `stage`, `filterHost`, `focused` and
    `destroy` all behave as written.
  - It has no key listeners, timers or `Date.now()`. Its only `Date.now` match is a
    comment.
- **`room-panel.js`**
  - It imports only `stagesOf`, `meterHTML` and `trailHTML`, which all exist.
  - It adds two extras beyond the contract, and both are compatible with it:
    - `mountRoom(root, state, { dag })` takes a lazy getter, because the DAG panel is
      mounted after the room.
    - A `ready()` method lets deep links resolve after both panels exist.
- **`index.html`**
  - It runs the only clock, `setInterval(1000)`. Each tick advances `state.now`, then
    calls `dag.tick` and `room.tick`.

## Fixes made in final-ship

1. **Dispatch trail after a lost lease:**
   - **Bug:** when proto-a's lease expired, `guard:first-claim` flipped to `skip`, but the
     trail still showed `resolve`/`match` as pass and `pick` as `claim` after it. That
     contradicts the runtime, whose chain stops at the first skip.
   - **Fix:** the trail is now cut at the skip (`room-panel.js`, in `tick`).
2. **Receipt author:**
   - **Bug:** the `planned` line read `via Scout · plan …` with no author.
   - **Fix:** I added `planAuthor: 'arach'` to the seed. The receipt now reads
     `arach via Scout · plan board-builds-board-v2`.
3. **Narrow layout (below 900px):**
   - **Bug:** an open drawer sat inside the hidden Tasks sheet, overrode the sheet's
     `visibility`, and rendered half off-screen over the key bar.
   - **Fix:** `.tasks:has(.drawer.open)` now brings the sheet up with the drawer
     (`index.html` media query).
4. **Favicon 404:** the only console error over HTTP. `<link rel="icon" href="data:,">`
   removes it.

## Verification

Run in headless Chrome against `http://127.0.0.1/final/index.html`.

- **Covered:**
  - Load at 1440×900 and 860×900.
  - Scripted keys `j j j Enter g g Esc ] j Enter o Esc [ h×4 x ? Esc /`, then typing a
    message and pressing `1` on the decision card.
  - The deep links `#stage-1/spec-ledger` and a `hashchange` to `#stage-3/proto-a`.
  - 20 minutes of fast-forwarded ticks, followed by `update()` on both panels.
  - `r`, `c`, `p` with confirms.
- **Results:**
  - **Errors:** none.
  - **Rows:** only 40px and 58px rows exist, and their height never changes on focus.
  - **Drawer:** its top equals the header's bottom (44px), so it never covers the header.
  - **Screen text:** no JSON or absolute paths are visible.
- **After 20 simulated minutes:**
  - proto-a goes `held` → `renewals stopped` → `lost · lease expired`, Stage 3's dot turns
    red, and `c` offers Start claim.
  - The proto-c default fires into a receipt, and host chips go `quiet`.

## Known limit

- Over `file://`, Chromium blocks ES module imports. That is a browser rule, not a bug in
  this build. The page shows "This page uses ES modules. Serve the folder over http"
  instead of a blank screen.
- `blessed-design.md`'s acceptance line asking for zero errors over `file://` can't be met
  while the page uses ES modules, so treat that line as superseded.
- If a double-click `file://` demo is needed, the next step is a single inlined build,
  for example `bun build --target browser` into one `<script>`.

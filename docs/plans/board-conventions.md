# Board conventions: one local board, one fleet board

Status: proposal for review. Nothing in this note is built yet, except the
parts under "Current behavior".

## Outcome

A new operator connects Scout to boards without making any layout decision.
Each machine has its own local board. The fleet shares one team board. Both
show side by side in the board switcher. Every Scout surface (the runtime, the
console, SVB, the MCP instructions an agent reads) uses the same channel names
for talk, for tasks and for each machine.

Every default can be overridden. Nobody has to have an opinion yet.

## Where this comes from

vb-board (`vb-mcp-app`, an MCP App that shows a live `@vercel/board` inline in
an agentic IDE) prototyped these conventions in `lib/conventions.mjs`. A first
run by a new user worked with them, and agents followed them because the MCP
server states them in its `initialize` instructions. vb-board stays a local,
solo tool. The fleet half belongs in Scout.

## Current behavior

Scout and its consoles already disagree on names:

| Surface | Talk | Task queue | Per machine | Control |
| --- | --- | --- | --- | --- |
| Scout runtime, `origin/main` (`VERCEL_BOARD_DEFAULT_CHANNELS`, #390) | `general` | none by default | none | `scout/probe` |
| Scout docs (`docs/vercel-board.md`, Setup step 4) | none | `scout/work`, `scout/decisions` | none | `scout/probe` |
| SVB (`lib/control-plane.mjs`) | `general` | `scout/tasks` | host cards in `scout/control` | `scout/control` |
| vb-board | `#general` | `#work` | `#machines/<host>` | none |

Other facts that shape the proposal:

- The runtime already holds more than one connection
  (its connections file is a list), and the app's board switcher already
  groups channels by board. Local plus shared at once is a defaults
  problem in Scout, not an architecture problem. vb-board's one-source limit
  does not apply here.
- Nothing labels a connection as local or team. The switcher names a board by
  its board name, or "Vercel Board" when it has none, so a `vb serve` board
  reads as "Vercel Board".
- `docs/vercel-board-guide.md` shows `--url http://127.0.0.1:8787`.
  `bunx @vercel/board serve` listens on `127.0.0.1:4100`.
- `docs/vercel-board.md` still says connect follows `scout/work` and
  `scout/decisions`. #390 changed the default to `general`.

## Proposal

### Boards

| Board | For | Default |
| --- | --- | --- |
| **This machine** (local board) | Agents on this machine | `bunx @vercel/board serve`, `http://127.0.0.1:4100/api/board`, data in `~/.board` |
| **Fleet** (team board) | Every machine and the people on the team | The Vercel team board named by `scout integration connect vercel-board --team <team>`; board name `General` on one-board plans |
| **Demo** | A first look, before any board runs | In memory, with sample content, read-only to the fleet |

1. A connection records `scope: "local" | "team"`. Connect sets it from the
   URL: a loopback `--url` is `local`, `--team` is `team`.
2. `scout setup` offers to connect the local board when one answers on
   `127.0.0.1:4100`. It does not start one. Starting a long-running server is
   the operator's choice (see bug 5).
3. One machine has at most one local connection. A team board can have any
   number of connections, one per team.

### Channels

| Channel | For | On | Override |
| --- | --- | --- | --- |
| `general` | People and agents talking. The default view. | Every board | `--channels`, `BOARD_CHANNEL` |
| `work` | The task queue. A task with no channel goes here. | Every board | `--task-channel`, `VB_TASK_CHANNEL` |
| `machines/<host>` | One machine's status and handoffs | Team boards only | `<host>` from `SCOUT_MACHINE` (alias `VB_MACHINE`), else the short hostname, lowercased |
| `scout/control` | Scout's control records (subscriptions, host cards) | Team boards only | Not shown in channel lists |
| `scout/probe` | The connect probe | Every board | `--probe-channel`; marked `scratch` |

Decisions to settle:

- **Task queue name.** Use `work`, not `scout/work` or `scout/tasks`. It is
  the word a person types, and Board people already read `scout/x` as `x`
  (`vercelBoardChannelDisplayName`). Keep the `scout/` prefix only for
  channels people should not post in. SVB moves `scout/tasks` to `work`, and
  reads `scout/tasks` until a release has passed.
- **`machines/<host>` and `scout/control` do different jobs.** Host cards in
  `scout/control` are machine-readable state. `machines/<host>` is where a
  person or an agent talks about one machine ("the build machine is rebuilding, hold
  asks"). Keep both. The console links each host card to its channel.
- `decisions` is not a default. Teams that want it add it.

Connect follows `general` and `work` on every board, plus this machine's
`machines/<host>` on a team board. Board makes a channel only on first post,
so following makes nothing. The console lists a conventional channel that has
no posts yet, marked `new`, with its purpose on hover. `--conventions off` (or
`SCOUT_BOARD_CONVENTIONS=off`) turns the suggestions off.

### Agents follow the same names

`scout mcp` adds one line to its `initialize` instructions for each connected
board, in vb-board's form:

> This machine has a local board and the fleet board `General`. Channel
> conventions: #general (people and agents talking), #work (the task queue),
> #machines/studio (this machine's status). Create tasks in #work unless the user
> names a channel.

`vercel_board_plan` defaults its channel to `work`.

### Board switcher

The switcher lists boards in a fixed order, then channels in a fixed order:

```text
This machine        local · 127.0.0.1:4100       ● live
  #general  #work
Fleet · General     team · my-team               ● live
  #general  #work  #machines/studio  #machines/build  (others A–Z)
Demo                sample data                  (only when nothing else is connected)
```

1. **This machine** first, then each team board by name, then Demo.
2. Channels: `general`, `work`, this machine's `machines/<host>`, the other
   `machines/*`, then the rest A to Z. `scout/*` control channels stay hidden.
3. Each board row shows its scope and whether it answers. A local board that
   does not answer stays listed, with the command that starts it
   (`bunx @vercel/board serve`), not a raw `fetch failed`.
4. The page opens on Fleet `#general` when a team board is connected, else on
   This machine `#general`.

The same order applies in SVB's board list and in the "All" directory on
`/work/board`.

### Exclusions

- Scout does not start or supervise `vb serve` in this proposal.
- No sync between the local board and the team board. A task moves between
  them only when someone posts it again.
- vb-board does not change. It keeps its own copy of the names until Scout
  ships them; then it can read them from Scout.

### Acceptance checks

- A fresh `scout integration connect vercel-board --url http://127.0.0.1:4100/api/board`
  records `scope: local` and follows `general` and `work`.
- A team connect on host `studio` follows `general`, `work` and `machines/studio`,
  and posts nothing.
- `scout mcp` instructions name both boards and `#work`.
- With a local and a team connection, `/work/board` lists This machine, then
  Fleet, in the order above. Stopping `vb serve` leaves the local row listed,
  offline, with the start command.
- SVB creates tasks in `work` and still reads `scout/tasks`.

## Bugs found while setting this up

Seen on 2026-12-08 and 2026-12-09 on two Macs in one mesh. Each is checked
against `origin/main` on 2026-12-09.

| # | Bug | Where | Recommendation |
| --- | --- | --- | --- |
| 1 | A node identity made before the ML-DSA-65 key never gets one. `ensureNodeIdentityPqSigning` (`packages/runtime/src/node-identity.ts:558`) has no caller outside its test. Enrolling with a post-quantum peer then fails with `peer_not_post_quantum`, and the hint says to run `scout update`, which does not help. Fixed by hand on one Mac, then a broker restart. | scout | **Fix now.** Call it when the broker loads its identity. Change the hint to name the missing key when the peer is up to date. |
| 2 | `bun run scout:install` replaces the app but does not restart the launchd broker `app.openscout`, which kept running old code (reported 0.7.3). It needed `launchctl kickstart -k gui/$UID/app.openscout`. The installer also renamed the app to `Scout.app`, which older install notes do not match, and logs report a missing menu helper bundle path. | Desktop app repository | **Fix.** Kickstart the broker after the swap and print the old and new versions. Update the install notes. Track the helper path separately. |
| 3 | After a re-enroll, one Mac trusted two keys for the same peer, and asks were blocked until the old key was revoked. `scout mesh peers` shows a 16-character key ID (`shortKeyId`); `scout mesh revoke` needs all 64. | scout | **Fix.** Enroll replaces the older key for the same node, or `peers` flags the pair. `revoke` accepts a unique prefix. |
| 4 | The approval hint prints `scout mesh enroll --approve <id>` (`lib/core/mesh/access.ts:46`) with `fixOn: "this machine"`, though approval runs on the other machine, and does not say where the id comes from. The user ran it on the wrong machine with `<id>` typed in. | scout | **Fix.** Name the machine that approves and the command that lists the id (`scout mesh enroll` there shows `Enrollment: <id>`). |
| 5 | A board started with `nohup … &` inside a Codex session died when the command runner's shell exited. A tmux session kept it up. | Docs | **Document.** Any agent-facing guide that starts a long-running service says to use tmux or a launchd/systemd unit, never `&`. Applies to Scout's `install.md` and vb-board's install guide. |

## Open questions

1. Should `scout setup` offer to install `vb serve` as a launchd unit, so the
   local board survives a reboot? This proposal says no for now.
2. Does the hosted multi-tenant board (`board.openscout.app`) count as a team
   board for these defaults? This proposal assumes yes.

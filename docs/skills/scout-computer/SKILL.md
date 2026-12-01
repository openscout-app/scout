---
name: scout-computer
description: Drive native macOS surfaces and real non-headless browsers with Scout Computer. Use when observing the screen, resolving targets, clicking or typing through ScoutComputer.app, working an app off the user's screen on the agent screen, recording a capture, or choosing between Scout-owned Chrome, Scout Browser Companion, and the user's regular browser.
compatibility: Requires macOS with ScoutComputer.app and the Scout MCP server (or standalone @scout-computer/mcp).
---

# Scout Computer

Scout Computer is native computer-use for Scout. `ScoutComputer.app` owns
AppKit, permissions, the supervision HUD, the off-screen agent screen, and
recording. Agents drive it through `scout_computer_*` MCP tools (or
`scout computer` / `scout browser` CLI). Do not reimplement capture or
accessibility, and never default to headless Playwright or Puppeteer when
Scout Computer is available.

When this skill is invoked, observe first, then act. Show the user what you
saw. Do not claim a recording finished until the finished marker or
`scout_computer_record_status` says it did.

## Prerequisite

```text
scout_computer_status
```

Check `available`, `agentConnected`, `driveState`, and the agent's macOS
Accessibility and Screen Recording permissions. `available` is true when the
Scout runtime reaches a Scout Computer that serves leases.

- **Never launch `ScoutComputerAgent` directly.** The Scout runtime holds the
  one connection to the running agent, and the `scout_computer_*` tools go
  through the runtime.
- **Never hijack the user's keyboard or focus** while they are working at the
  desktop. Use the agent screen or Scout Browser Companion instead.

## Leases

With the Scout MCP server and the `scout computer` CLI, every call that reads
or acts on an app runs under a scoped lease that the Scout runtime holds.

- A call with no lease is refused with `scoped_lease_required`. Nothing is run.
- On a host whose Scout Computer does not serve leases, every such call is
  refused with `host_agent_unsupported`. Update Scout Computer on that host.
- `scout_computer_status`, `scout_computer_drive_status` and
  `scout_computer_windows` with no app need no lease.

## Drive loop

1. Call `scout_computer_driver_identify` once when using `@scout-computer/mcp`
   and the connection does not already name the agent.
2. Call `scout_computer_drive_begin` with an agent identity and a short task.
   With the Scout MCP server, `targets` is required: app bundle ids, or
   `agent-screen` for the agent's own screen. `tiers` is `read`, `act` or
   both, and `screen` is `agent` or `live`. If the receipt has
   `data.consent: "pending"`, the operator has been asked at the host: retry
   the call; it answers pending until they decide.
   From the CLI, `drive begin` also prints a drive token once; pass
   `--lease-id <id> --drive-token <token>` (or set `SCOUT_DRIVE_TOKEN`) on
   every later command for that lease.
3. Pass the returned `leaseId` to observe and act calls. An MCP session may
   leave it out to use the last lease it began.
4. Call `scout_computer_drive_note` before each beat so the floating Scout
   Computer supervision HUD shows the current step.
5. When using `@scout-computer/mcp`, call `scout_computer_drive_aim` to move
   the synthetic cursor and highlight a region before acting, or
   `scout_computer_drive_play` to run a named sequence of beats (`note`, `aim`,
   `wait`, `act`).
6. Prefer observation and Accessibility inspection before sending input.
7. Call `scout_computer_drive_release` when the work ends.

When the operator stops or refuses a lease, every call under it is refused
with that answer. Begin a new lease only if the work should continue.

`scout_computer_stage_set` declares a flat color drape plus the windows that
sit on it. Never write the desktop picture.

## Arranging windows

To arrange the operator's windows, use the window tools. They need no lease and
ask the operator nothing.

| Do | MCP | CLI |
| --- | --- | --- |
| List or find windows | `scout_wm_windows { query? }` | `scout wm list`, `scout wm search <query>`, `scout wm map` |
| Move one window | `scout_wm_place { query?, slot }` | `scout wm place <query> [slot]`, `scout wm tile <slot>` |
| Set several at once and bring them forward | `scout_wm_stage { grid?, windows: [{ window, slot? }] }` | `scout wm stage 3x2 claude=1-5 scout=r1c3 notes` |
| Lay several out side by side | `scout_wm_distribute { query? \| windowIds?, region? }` | `scout wm distribute [query]` |
| Put the last ones back | `scout_wm_undo` | `scout wm undo` |

A slot is a name (`left`, `top-right`, `left-third`) or cells of a grid. A grid
is columns x rows and its cells count from 1, left to right and then down:
`3x2:3` is cell 3, `3x2:1-5` the block from cell 1 to 5, `3x2:r1c3` row 1 slot 3.

For anything the commands do not say directly, write code: `scout wm run
<file.js>` (or `-`, or `--eval <code>`) runs JavaScript with `wm` in scope.

```js
const g = wm.grid(3, 2);
await wm.stage([["claude", g.span(1, 5)], ["scout", g.row(1).slot(3)], ["notes", g.cell(6)]]);
```

`scout wm --help` lists what `wm` has.

A window is named by its number, app name or bundle id. Titles are not read,
nothing is focused, and only a stage raises. Protected apps and agents' own screens are
left out. Do not use AppleScript or input events to move a window.

## Agent screen

The agent screen is a private virtual display off in a corner of the
arrangement. Each lease has its own. `scout_computer_layer_open` opens it, and
the user watches through a small PiP. The lease must name `agent-screen`.

| The user… | Work |
| --- | --- |
| keeps working while you act, or says "don't touch my screen" | On the agent screen (`scout_computer_layer_open`) |
| wants a page read or driven through the DOM in an isolated browser | Managed Chrome (`browser_open { mode: "managed" }`), then `browser_snapshot` / `browser_click` / `browser_fill` |
| wants DOM inspection on a tab in their own signed-in Chrome | Scout Browser Companion (`browser_status` → `browser_tabs` / `browser_snapshot`) |
| points at something in front of them ("this dialog") | On their screen: a lease with `screen: "live"` that names the app, then observe and act |
| wants to watch it happen, or asks for a staged take | On their screen, with `scout_computer_stage_set` and `scout_computer_record_start` |

```text
scout_computer_layer_open      { leaseId, apps? | bundleId?, width?, height?, pip?, sharing? }
scout_computer_layer_place     { leaseId, apps }
scout_computer_layer_snapshot  look first (milliseconds from the running feed)
scout_computer_act             acts on an app that is on the screen
scout_computer_layer_close     the moved windows go back and the virtual display is removed
```

Name apps by bundle id with `apps` on `scout_computer_layer_open`, or later
with `scout_computer_layer_place`: all the open windows of those apps move to
the agent's own screen, and they go back when the run ends. The lease must name
each app. An app moves whole: one window cannot be moved by id or by title.

Use `scout_computer_layer_snapshot` to inspect what is on the screen. If the
user hid the viewer, `scout_computer_layer_pip` brings it back. The operator
owns the PiP and can stop the run from it.

### Sharing an agent screen

The agent that opens a screen chooses who else may use it. There are three levels:

| Level | Other agents may |
| --- | --- |
| `private` (the default) | do nothing on the screen |
| `watch` | watch it |
| `act` | watch it, or act on it |

Set the level with `sharing` on `scout_computer_layer_open`, and change it
later with `scout_computer_layer_share`. Only the lease that opened the screen
may change it. Lowering the level to `private` removes every agent that
joined; lowering it to `watch` makes every acting agent a watcher. The windows
those agents placed go back first. Raising the level adds nobody.

A second agent joins in its own `scout_computer_drive_begin`:

```text
scout_computer_drive_begin  { task, targets: ["agent-screen", ...], tiers: ["read"], joinScreen, joinRole: "watch" }
scout_computer_drive_begin  { task, targets: ["agent-screen", "com.apple.Safari"], tiers: ["read", "act"], joinScreen, joinRole: "act" }
```

- Pass `joinScreen` and `joinRole` together. The opener gives you the screen
  id: it is `screenId` in its `scout_computer_layer_open` receipt.
- The lease must name `agent-screen`, with the `read` or `act` tier to watch
  and the `act` tier to act.
- A join cannot have `any-app` in `targets`. Name each app by bundle id.
- The operator is asked at the host for each join, unless they have always
  allowed that join. A join is refused without a prompt when the screen is not
  open, when its level does not allow the role, or when it is full.
- A watcher sees everything on the screen.
- Joining gives no app. To act in an app, your own lease must name it.
- The screen's opener will see what an acting joiner puts there, in its
  snapshots and recordings; it still cannot act in or read an app its own
  lease does not name.
- One join for each lease. A lease that joined cannot open a screen of its
  own, and a lease that opened one cannot join another.
- When the join is active, the receipt has `screenId` and `joinRole`, and the
  layer tools use that screen. If the receipt says `consent: "pending"`, they
  appear in `scout_computer_drive_status` after the operator accepts.

What a member may do:

| Tool | Opener | Acting member | Watching member |
| --- | --- | --- | --- |
| `scout_computer_layer_status`, `scout_computer_layer_snapshot` | yes | yes | yes |
| `scout_computer_layer_place`, acts on the screen | apps its lease names | apps its own lease names | no |
| `scout_computer_layer_close`, `scout_computer_layer_pip`, `scout_computer_layer_share` | yes | no | no |

`scout_computer_layer_status` reports `sharing` and `members`: each member's
name with `opener`, `act` or `watch`. Pointer acts on one screen run one at a
time, so an act can answer `screen_busy`: retry it.

The screen closes for everyone when its opener's lease ends, and every window
goes back. When a joined agent's lease ends, only the windows it placed go
back and the screen stays.

Sharing and joining work only on a host whose Scout Computer serves shared
agent screens. On any other host they are refused.

Close the screen when the work ends. The windows go back.

## Observe, resolve, act

Inspection (read-only):

```text
scout_computer_status
scout_computer_windows         { }                            the host's window order; no lease
scout_computer_windows         { leaseId, bundleId | pid }    one app's windows
scout_computer_screenshot      { leaseId, bundleId | pid, windowId?, outputPath? }
scout_computer_inspect         { leaseId, bundleId | pid }
```

A screenshot is of one app's window. No lease covers a region or the whole
screen. An app is named by its bundle id (or a pid), never by its display
name: `scout_computer_windows` with no arguments lists the bundle ids.

In `@scout-computer/mcp`, target-first input follows the full Action loop:

```text
scout_computer_observe_snapshot
scout_computer_resolve_target
scout_computer_act_execute
scout_computer_observe_snapshot
```

In the built-in Scout MCP server, `scout_computer_act` accepts `click`, `type`,
`key`, `scroll`, `drag`, `ax_press`, `ax_set`, and `ocr`, each under a lease:

- Prefer Accessibility (`ax_press`, `ax_set`) over raw coordinates.
- `type`, `key`, `ax_press`, `ax_set` and `ocr` need a target app (`bundleId`
  or `pid`), and the lease must name it. `click`, `scroll` and
  `drag` need a point.
- `ocr` reads the text in the target app's window. It does not read an image
  file.
- `scout_computer_focus` launches an app or brings it forward. It does not
  focus one window by title.

## Recording

When connected to `@scout-computer/mcp`:

```text
scout_computer_session_create
scout_computer_record_start
scout_computer_record_status
scout_computer_record_stop
scout_computer_artifacts_list
```

`scout_computer_record_start` is an acknowledgement only. Completion is the
`.mov` file, the `.finished` marker, and `scout_computer_record_status`. Keep
`recordingId`, `outputPath`, `stopFile`, and `finishedFile` until the run is
complete. Use `scout_computer_layer_record` to record the agent screen itself.

## Which browser

| Surface | Control |
| --- | --- |
| The user's regular Chrome (URL open) | Open-only with `browser_open { mode: "regular" }`. |
| The user's regular Chrome (signed-in tabs, DOM) | Scout Browser Companion extension when connected. |
| A Scout-owned Chrome identity | Real non-headless Chrome over CDP (`browser_open { mode: "managed" }`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_resize`, `browser_screenshot`). |
| A Scout-owned identity seeded from a real profile | Only with explicit user confirmation (`confirm: true`) and a domain allowlist. |

Regular Chrome is not a CDP DOM target: Chrome 136 and later ignore remote
debugging on the default profile. Never copy passwords, cookies, or Keychain
secrets manually, and never submit purchases, publish, or delete without the
user's authority.

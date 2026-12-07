---
name: scout-computer
description: Drive real non-headless browsers (Chrome, Safari, Scout Browser Companion), arrange windows, and automate native macOS apps on a private off-screen Virtual Agent Space or live desktop with Scout Computer. Load this BEFORE any web browsing, UI verification, DOM inspection, screenshot, window layout, or desktop app task. Never default to headless Playwright, Puppeteer, or headless Chromium when Scout Computer is available.
compatibility: Requires macOS with Scout (and ScoutComputer.app for native desktop / agent-screen tools).
---

# Scout Computer (Browser + Virtual Agent Space + Desktop)

**Rule #1 — Real browsers first, never headless by default:**
Whenever a task involves opening a web page, inspecting DOM/UI state, clicking, filling forms, testing responsive layouts, taking screenshots, arranging windows, or driving a macOS app, use **Scout Computer** (`scua_browser_*`, `scua_layer_*`, `scua_drive_*`, `scua_*`, `scua_wm_*` MCP tools or `scout browser` / `scout computer` / `scout wm` CLI) instead of headless Playwright, Puppeteer, or raw AppleScript.

---

## 1. Top-to-Bottom Capability & Lease Map

Choose the lightest surface that fits the job:

| Goal | Tools (MCP / CLI) | Lease / Permissions | Disturbs user? |
| --- | --- | --- | --- |
| **Web pages, DOM, forms, responsive viewports, web screenshots (polite Virtual Agent Space default)** | `scua_browser_*` / `scout browser` | Own browser router lease (**no `scua_drive_begin`**); zero macOS TCC perms for managed Chrome | **No** (managed Chrome defaults to Virtual Agent Space when Scout Computer is running, and degrades to direct CDP when offline) |
| **Web pages directly without Scout Computer (Direct Browser Mode)** | `scua_browser_open { url, direct: true, mode: "managed" }` / `scout browser open <url> --direct --mode managed` (or `SCOUT_BROWSER_SCREEN=live`) | **Zero Scout Computer dependency**, zero leases, zero TCC perms | Opens real Chrome directly over CDP (pass `background: true` to stay in background) |
| **Arrange, tile, or stage windows** | `scua_wm_*` / `scout wm` | **No lease**, asks nothing | Never steals focus (only `stage` raises) |
| **Drive a native app or browser off-screen (Virtual Agent Space)** | `scua_drive_begin { targets: ["agent-screen", "<bundleId>"], tiers: ["read", "act"] }` + `scua_layer_*` + `scua_act` | Scoped Scout Computer lease + Accessibility / Screen Recording | **No** — runs on a private virtual display with an operator PiP viewer |
| **Observe or act on the user's live desktop** | `scua_drive_begin { screen: "live", targets: ["<bundleId>"], tiers }` + `scua_windows` / `scua_screenshot` / `scua_inspect` / `scua_act` | Scoped Scout Computer lease | Yes — only use when the user points at something on their screen |
| **Autonomous off-screen visual QA** | `scout computer verify` (CLI) | Managed automatically (opens lease + private Agent Space, writes `VERIFY.md`, tears down, optional `--show`) | No (PiP off by default) |

### If Scout Computer is offline (`agentConnected: false`)

- **To start Scout Computer:** run `scout computer start` (CLI). It is idempotent, launches `ScoutComputer.app` in the background (`open -g`) without stealing focus, skips incomplete/broken bundles, and waits for the host agent to connect. Use `scout computer doctor` if permissions or setup are needed.
- **To browse the web without Scout Computer:** you are **never blocked** by Scout Computer being offline or mid-rebuild — pass `direct: true` (or `screen: "live"`, CLI `--direct`, or `SCOUT_BROWSER_SCREEN=live`) to drive real Chrome directly over CDP.

---

## 2. Browser Tools (`scua_browser_*` / `scout browser`)

All `scua_browser_*` tools live in the default `scout` MCP server under one router lease, origin allow-list, and secret-cutoff boundary. **You do not need `scua_drive_begin` for `scua_browser_*`.**

### Choosing a browser (`adapter` & `mode`)

Default fallback order when `adapter` and `mode` are omitted: `scout-companion` → `scout-native` → `scout-safari` → `browser-use`.

| Adapter (`adapter` / `--adapter`) | Backing Browser | Best For | Supported Actions & Limits |
| --- | --- | --- | --- |
| **`scout-native`** | Real non-headless **Google Chrome** (also probes Canary/Chromium/Brave or `SCOUT_CHROME_BIN`) over CDP | **Full DOM + screenshots + responsive testing** in an isolated persistent profile (`mode: "managed"`), or opening a URL in regular Chrome (`mode: "regular"`, open-only) | **Full suite:** `profiles`, `open`, `tabs`, `snapshot`, `click` (CSS selector **or** visible label), `fill` (CSS selector **or** visible label), `resize` (viewport + mobile + DPR + `reset`), `screenshot`, `close` (`tab` or `browser`) |
| **`scout-companion`** | User's signed-in **Chrome or Safari** via Scout Browser Companion MV3 extension (`http://127.0.0.1:4321`) | Inspecting or acting on an already signed-in tab in the user's regular browser | `open`, `tabs`, `snapshot`, `click` (**CSS selector only**), `fill` (**CSS selector only**), `close`. No `screenshot`, `resize`, `profiles`, `tabId`, or `label` matching (acts on active tab). |
| **`scout-safari`** | macOS **Safari.app** via Apple Events (`do JavaScript`) | Testing or reading pages directly in Safari | `open` (current or `newTab`), `tabs`, `snapshot`, `click` (**CSS selector only**), `fill` (**CSS selector only**), `close`. No `screenshot`, `resize`, `profiles`, `tabId`, or `label` matching. Requires *Safari > Settings > Developer > Allow JavaScript from Apple Events*. |
| **`browser-use`** | External `browser-use` CLI on `PATH` | Explicit goal-driven browsing (`scout browser run <goal>`) | `open`, `goal` (CLI-only), `snapshot`, `screenshot`. |

**Routing rules to know:**
- Pass `mode: "managed"` (or `adapter: "scout-native"`) whenever you need **screenshots, viewport resizing, `label` matching, or a clean persistent Chrome profile**.
- **Virtual Agent Space vs Direct Browser Mode:** Managed Chrome defaults to `screen: "agent"` (Scout Computer's off-screen Virtual Agent Space with live PiP) when Scout Computer is connected, and degrades automatically to direct CDP when Scout Computer is offline. Pass **`direct: true`** (alias for `screen: "live"`, CLI `--direct`) or set **`SCOUT_BROWSER_SCREEN=live`** to drive Chrome directly over CDP with zero Scout Computer dependency.
- Pass `adapter: "scout-safari"` to target **Safari** explicitly.
- Pass `mode: "regular"` to open a URL in the user's regular Chrome window (open-only — Chrome 136+ ignores CDP on the default profile; use `scout-companion` for DOM control on signed-in regular tabs, or `scua_drive_begin` + `scua_*` for native window screenshots/clicks).

### Managed Chrome profiles (`profile`)

- Run `scua_browser_profiles` (or `scout browser profiles`) to list persistent managed profiles under `~/Library/Application Support/Scout/ChromeProfiles/` and `~/Library/Application Support/Action/ChromeProfiles/`.
- `scua_browser_profiles` lists **managed** profiles only (never the user's regular Chrome profiles).
- Default profile is `agent-browser` (overridable via `SCOUT_BROWSER_PROFILE`). Passing a new `profile` name to `scua_browser_open` creates a fresh persistent profile under `Scout/ChromeProfiles/<name>` so logins and cookies persist across runs for that workflow.
- Never copy passwords, cookies, or Keychain secrets manually, and never submit purchases, publish, or delete without the user's authority.

### MCP tools (built into default `scout` MCP server)

```text
scua_browser_status                                                      # adapter health + active lease
scua_browser_profiles                                                    # list managed Chrome profiles
scua_browser_open       { url, direct?, screen?, pip?, adapter?, mode?, profile?, newTab?, background?, allowOrigins? }
scua_browser_tabs       { adapter?, profile? }                           # list open tabs
scua_browser_snapshot   { adapter?, profile?, tabId?, url? }             # DOM + interactive elements + selectors + text
scua_browser_click      { selector?, label?, adapter?, profile?, tabId? }# click (label is scout-native only)
scua_browser_fill       { selector?, label?, text, adapter?, profile? }  # fill input/textarea/contenteditable
scua_browser_resize     { width?, height?, mobile?, reset?, profile? }   # responsive viewport (scout-native only)
scua_browser_screenshot { outputPath?, tabId?, url?, profile? }          # save PNG and return path (scout-native only)
scua_browser_close      { scope?: "tab"|"browser", adapter?, profile? }  # close tab or managed browser
```

### CLI equivalents

```bash
scout browser status
scout browser profiles
scout browser open https://example.com --mode managed --profile qa
scout browser open https://example.com --direct --mode managed --profile qa   # direct CDP without Scout Computer
scout browser open https://example.com --adapter scout-safari --new-tab
scout browser snapshot --adapter scout-native
scout browser click --label "Sign in" --adapter scout-native
scout browser fill "#email" "dev@example.com" --adapter scout-native
scout browser resize --width 390 --height 844 --mobile
scout browser screenshot --output /tmp/page.png
```

---

## 3. Virtual Agent Space (`scua_layer_*`)

The **agent screen** is a private virtual display off in a corner of the desktop arrangement. Each lease has its own. `scua_layer_open` opens it, moves the leased apps onto it, and shows the user a small PiP viewer so you can work **without stealing focus or touching the user's desktop**.

Use the agent screen whenever the user is working at their Mac, says "don't touch my screen", or you need to drive a native macOS app or browser window in isolation.

```text
scua_drive_begin     { task, targets: ["agent-screen", "com.google.Chrome"], tiers: ["read", "act"], screen: "agent" }
scua_layer_open      { leaseId?, apps: ["com.google.Chrome"], width?, height?, pip?, sharing? }
scua_layer_place     { leaseId?, apps: ["com.apple.Safari"] }
scua_layer_snapshot  { leaseId?, screenId?, windowId?, full?, out? }   # fast PNG from running capture feed
scua_act             { leaseId?, kind: ..., bundleId: "com.google.Chrome", ... }
scua_layer_pip       { leaseId?, screenId? }                           # re-show PiP if operator closed it
scua_layer_status    { leaseId?, screenId? }                           # sharing level, members, placed apps
scua_layer_close     { leaseId?, screenId? }                           # returns all windows & removes display
scua_drive_release   { leaseId?, outcome: "done", summary }
```

- Name apps by **bundle ID** (discoverable via `scua_windows {}` with no lease). An app moves whole — single-window moves by `windowId` or title are not supported.
- Every app passed to `scua_layer_open` or `scua_layer_place` must also be listed in `targets` on `scua_drive_begin` alongside `"agent-screen"`.
- The operator owns the PiP viewer and can stop the run from it at any time. Always close the screen and release the lease when done so windows return cleanly.

### Sharing an agent screen between agents

Set `sharing` on `scua_layer_open` (`"private"` default, `"watch"`, or `"act"`) and change it later with `scua_layer_share` (opener only):

| Level | Other agents may |
| --- | --- |
| `private` (default) | do nothing on the screen |
| `watch` | watch snapshots (`scua_layer_snapshot`, `scua_layer_status`) |
| `act` | watch or place/act on apps named in their own lease |

A second agent joins via its own `scua_drive_begin` using the opener's `screenId`:

```text
scua_drive_begin { task, targets: ["agent-screen"], tiers: ["read"], joinScreen: "<screenId>", joinRole: "watch" }
scua_drive_begin { task, targets: ["agent-screen", "com.apple.Safari"], tiers: ["read", "act"], joinScreen: "<screenId>", joinRole: "act" }
```

- `joinScreen` and `joinRole` must be passed together; `any-app` is forbidden on joins.
- When the opener's lease ends, the screen closes for everyone and all windows return. When a joiner's lease ends, only the joiner's placed windows return.

---

## 4. Leases & Native Desktop Tools (`scua_drive_*`, `scua_*`)

Every native desktop read/act/layer tool (except `scua_status`, `scua_drive_status`, `scua_windows {}`, and all `scua_wm_*`) requires a scoped lease from `scua_drive_begin` — calling without one returns `scoped_lease_required`.

### Drive loop

1. Check health once: `scua_status` (verifies `available`, `agentConnected`, and macOS Accessibility / Screen Recording permissions).
   - If `agentConnected` is `false`, run **`scout computer start`** (launches `ScoutComputer.app` in the background and waits for connection). **Never launch the raw `ScoutComputerAgent` binary directly** — the Scout runtime holds the single connection on port 4319.
   - If you only need web browsing and Scout Computer is unavailable, use Direct Browser Mode (`scua_browser_open { url, direct: true, mode: "managed" }` / `scout browser open <url> --direct --mode managed`).
2. Discover app bundle IDs (no lease needed): `scua_windows {}`.
3. Open a scoped lease: `scua_drive_begin { task, targets: ["com.example.App"], tiers: ["read", "act"], screen: "agent" | "live" }`.
   - If the receipt has `data.consent: "pending"`, the operator is being prompted at the host — wait/retry until accepted.
   - In MCP, `leaseId` can be omitted on follow-up calls to reuse the session's last lease.
   - In CLI, `scout computer drive begin` prints a one-time `driveToken` — pass `--lease-id <id> --drive-token <token>` (or set `SCOUT_DRIVE_TOKEN`).
4. Call `scua_drive_note { note }` before each step so the floating supervision HUD shows what you are doing.
5. Observe before acting, then act:

```text
scua_windows    { }                                         # host window order + bundleIds (no lease)
scua_windows    { leaseId?, bundleId | pid }                # one app's windows
scua_screenshot { leaseId?, bundleId | pid, windowId?, outputPath? }
scua_inspect    { leaseId?, bundleId | pid }                # Accessibility UI tree
scua_focus      { leaseId?, bundleId | pid, launch? }       # launch or activate app
scua_act        { leaseId?, kind: click|type|key|scroll|drag|ax_press|ax_set|ocr, bundleId | pid, ... }
```

- Name apps by `bundleId` or `pid` — display names (`--app` / `app`), window titles (`--title`), and full-screen regions are rejected.
- Prefer Accessibility (`ax_press`, `ax_set`) over raw coordinates.
- `ocr` reads text from the target app's live window (not an image file).
- Always finish with `scua_drive_release { leaseId?, outcome: "done"|"failed"|"cancelled", summary }`.

*(Optional standalone `@scout-computer/mcp` server adds `scua_driver_identify`, `scua_drive_aim`, `scua_drive_play`, `scua_stage_set`, `scua_observe_snapshot`, `scua_resolve_target`, `scua_act_execute`, `scua_record_*`, and `scua_layer_record` when explicitly connected; these are not part of the default `scout` MCP server.)*

---

## 5. Arranging Windows (`scua_wm_*` / `scout wm`)

Window tools require **no lease**, ask the operator nothing, never read window titles, and never steal focus (only `stage` raises). Do not use AppleScript or input events to move windows.

| Do | MCP | CLI |
| --- | --- | --- |
| List or find windows | `scua_wm_windows { query? }` | `scout wm list`, `scout wm search <query>`, `scout wm map` |
| Move one window | `scua_wm_place { query?, slot }` | `scout wm place <query> [slot]`, `scout wm tile <slot>` |
| Stage several at once | `scua_wm_stage { grid?, windows: [{ window, slot? }] }` | `scout wm stage 3x2 claude=1-5 scout=r1c3 notes` |
| Distribute side by side | `scua_wm_distribute { query? \| windowIds?, region? }` | `scout wm distribute [query]` |
| Undo last layout | `scua_wm_undo` | `scout wm undo` |

Slots accept named presets (`left`, `right`, `top-right`, `left-third`) or grid coordinates (`3x2:3`, `3x2:1-5`, `3x2:r1c3`). For custom layouts, `scout wm run <file.js>` (or `--eval <code>`) runs JS with `wm` in scope.

---

## 6. Autonomous Off-Screen Visual QA (`scout computer verify`)

For repeatable UI verification without touching the operator's screen, run `scout computer verify` (see `scout computer verify --help`). It opens a lease + private Agent Space (PiP off by default), runs steps (`navigate`, `click`, `type`, `key`, `scroll`, `wait`, `snapshot`, `ocr`, `assert-text`, `assert-absent`), writes `verify-report.json` + `VERIFY.md`, tears down cleanly, and optionally publishes a Scout Show packet (`--show`).

---

## Trust Rules

- **Observe before acting**: run `scua_browser_snapshot`, `scua_layer_snapshot`, `scua_inspect`, or `scua_screenshot` before clicking unfamiliar controls.
- **Origin allow-lists & secret cutoff**: pass `allowOrigins` on authenticated browser flows and stop observation before any secret-revealing action.
- **Never hijack focus**: use `scua_browser_*` or `scua_layer_*` (Virtual Agent Space) whenever the operator is working at their Mac.

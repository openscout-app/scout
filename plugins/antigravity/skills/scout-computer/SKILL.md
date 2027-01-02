---
name: scout-computer
description: Drive real non-headless browsers (Chrome, Safari, Scout Browser Companion), arrange windows, and automate native macOS apps on the off-screen Agent Screen or live desktop with Scout Computer. Load this BEFORE any web browsing, UI verification, DOM inspection, screenshot, window layout, or desktop app task. Never default to headless Playwright, Puppeteer, or headless Chromium when Scout Computer is available.
compatibility: Requires macOS with Scout (and ScoutComputer.app via `scout desktop install` for native apps / Agent Screen).
---

# Scout Computer

Use real browsers and the off-screen **Agent Screen** instead of headless Playwright/Puppeteer or raw AppleScript. Scout Computer starts automatically on demand — you do not need a preflight start call.

## Two recipes to start with

### 1. Web pages, DOM, forms, responsive viewports, screenshots
No `scua_drive_begin` needed — call `scua_browser_*` directly:

```text
scua_browser_open       { url: "http://127.0.0.1:3000", mode: "managed" }
scua_browser_snapshot   { }
scua_browser_click      { label: "Sign in" }          # or { selector: "#submit" }
scua_browser_fill       { label: "Email", text: "dev@example.com" }
scua_browser_resize     { width: 390, height: 844, mobile: true }
scua_browser_screenshot { outputPath: "/tmp/page.png" }
```

### 2. Native macOS apps (off-screen Agent Screen)
Runs on a private off-screen display with an operator PiP viewer so you never steal focus:

```text
scua_windows        { }                               # list running apps + bundleIds (no lease)
scua_drive_begin    { task: "Verify settings UI", targets: ["agent-screen", "com.example.App"], tiers: ["read", "act"] }
scua_layer_open     { apps: ["com.example.App"] }     # moves app onto the Agent Screen
scua_layer_snapshot { }                               # fast PNG capture from the Agent Screen
scua_act            { kind: "ax_press", bundleId: "com.example.App", title: "Save" }
scua_layer_close    { }
scua_drive_release  { outcome: "done", summary: "Verified settings UI" }
```

If a call fails, read `data.retryable` and `data.next` in the receipt (for example, warming up on first use, pending operator consent, or missing install via `scout desktop install`).

---

## Reference (below the fold)

### Browser adapters & profiles (`scua_browser_*` / `scout browser`)

Default fallback when `adapter` and `mode` are omitted: `scout-companion` → `scout-desktop` → `scout-native` → `scout-safari` → `browser-use`.

Check `scua_browser_status` (`readiness.ready` / `readiness.recommendedAdapter`). When `scout-desktop` is available, you can drive Scout Desktop's built-in browser tabs immediately (`adapter: "scout-desktop"`, `mode: "managed"`) for `open`, `tabs`, `snapshot`, `click`, `fill`, `resize`, and `screenshot` — do not block on optional dedicated Chrome `"Scout"` profile setup when a ready adapter is already available.

| Adapter | Backing Browser | Best For | Key Notes |
| --- | --- | --- | --- |
| **`scout-desktop`** (`mode: "managed"`) | Scout Desktop's built-in Chromium tabs over local relay | Immediate screenshots, responsive `resize`, DOM `snapshot`, `click`/`fill` with visible operator takeover | Full suite (`open`, `tabs`, `snapshot`, `click`, `fill`, `resize`, `screenshot`); tabs belong to the operator (`close` is refused). |
| **`scout-native`** (`mode: "managed"`) | Real non-headless Chrome over CDP | Isolated managed Chromium profiles when an optional separate Chromium-family browser is installed | Full suite (`profiles`, `open`, `tabs`, `snapshot`, `click`, `fill`, `resize`, `screenshot`, `close`). `mode: "regular"` is open-only. |
| **`scout-companion`** | Signed-in Chrome or Safari via MV3 extension | Inspecting/acting on an already signed-in tab | Active tab, CSS selectors only (no `screenshot`, `resize`, or `label` matching). Personal profile requires explicit approval. |
| **`scout-safari`** | macOS Safari via Apple Events | Testing directly in Safari | CSS selectors only; needs *Safari > Developer > Allow JavaScript from Apple Events*. |
| **`browser-use`** | External `browser-use` CLI | Goal-driven CLI runs (`scout browser run <goal>`) | `open`, `goal`, `snapshot`, `screenshot`. |

- Managed Chrome profiles live under `~/Library/Application Support/Scout/ChromeProfiles/` (default: `agent-browser`). Run `scua_browser_profiles` to list them, or pass a new `profile` name to `scua_browser_open` for persistent cookies/logins.
- Never copy passwords or Keychain secrets manually, and pass `allowOrigins` on authenticated flows.
- **Where a browser action runs:** managed Chrome uses the Agent Screen by default and runs directly when Scout Computer is offline. `supervision.delivery` in the receipt says which: `agent_screen`, `direct`, or `none` (not run). `screen: "agent"` requires the Agent Screen: the action runs there or not at all. `screen: "live"` (`direct: true`) chooses direct browsing. In MCP, later actions follow the choice made on open; in the CLI, pass `--screen agent` or `--direct` on each command.
- **When the operator refuses, has not answered, or has the screen,** the action is not run (`agent_screen_refused`, `agent_screen_pending`, `agent_screen_paused`). Follow `data.next`. Do not switch to direct browsing or another browser to get around it.

### Agent Screen & native desktop leases (`scua_drive_*`, `scua_layer_*`, `scua_*`)

- **App identity:** Always pass `bundleId` or `pid` (discoverable via `scua_windows {}`). Display names (`app`) and window titles are rejected.
- **Lease reuse:** In MCP, omit `leaseId` on follow-up calls to reuse the session's active lease. In CLI, pass `--lease-id` + `--drive-token` (or `SCOUT_DRIVE_TOKEN`).
- **Supervision HUD:** Call `scua_drive_note { line }` before notable steps. If `scua_drive_begin` returns `consent: "pending"`, call `scua_drive_wait` to wait for operator approval. If the lease is over, the answer says why (`endReason`): do not ask again after the operator refused or stopped it. Prefer Accessibility (`ax_press`, `ax_set`, `scua_inspect`) over raw coordinates.
- **Recording:** Pass `record: true` to `scua_layer_open`, or use `scua_layer_record { action: "start" | "stop", out? }` to capture an Agent Screen movie.
- **Live desktop (`screen: "live"`):** Only use when the user explicitly points at something on their live screen. Denied by default; requires operator policy allow.
- **Sharing an Agent Screen:** Pass `sharing: "watch"` or `"act"` on `scua_layer_open` (or update with `scua_layer_share`). A second agent joins via `scua_drive_begin { targets: ["agent-screen", ...], tiers, joinScreen: "<screenId>", joinRole: "watch"|"act" }` (`any-app` is forbidden on joins).
- **Clean up:** Always call `scua_layer_close` and `scua_drive_release` when done so windows return cleanly.

### Window tiling (`scua_wm_*` / `scout wm`)

No lease required, never steals focus (only `stage` raises):
- `scua_wm_windows { query? }` / `scout wm list`
- `scua_wm_place { query?, slot }` (`left`, `right`, `top-right`, `3x2:1-5`, `3x2:r1c3`)
- `scua_wm_stage { grid?, windows }`
- `scua_wm_distribute { query? | windowIds?, region? }`
- `scua_wm_undo`

### Policy & troubleshooting (CLI)

Scout Computer policy has two switches: **`agent_screen`** (allowed for local agents by default; includes on-demand start and status) and **`live_desktop`** (denied unless explicitly allowed). Remote and guest callers are always denied. Exact-agent `allow` rules apply only to broker-verified sessions; unverified local terminals use `*` / `localDefaults` and Scout Computer's hardware consent prompt.

- Inspect / test policy: `scout computer policy show` / `scout computer policy check --agent <id> --capability <agent_screen|live_desktop>`
- Propose elevated access (for verified agents): `scout computer policy allow --agent <id> --capability live_desktop --propose --rationale "..."`
- Autonomous off-screen QA: `scout computer verify --help`
- Manual CLI start / doctor: `scout computer start`, `scout computer doctor` (never launch the raw `ScoutComputerAgent` binary directly — the runtime owns `~/.openscout/run/computer.sock`).

## Feedback on Scout issues

This workflow does not authorize sharing. If the operator separately permits sharing feedback with Scout, automatically report each verified Scout bug once, including one you worked around. Skip task errors, permission prompts, pending waits and reporting failures. Use `scout feedback --note-only "<summary>"` if supported or `feedback_send` with `noteOnly: true` if its schema allows it. Share only the tool/version, step, expected vs observed behavior and safe error code. Exclude page or screen data, credentials, identifiers, private content, logs and attachments. If unsupported or uncertain, tell only the operator.

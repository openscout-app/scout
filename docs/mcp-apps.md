# Scout MCP Apps and ADE plugins

`scout mcp` ships eight interactive **SEP-1865 MCP Apps** (`ui://scout/*`) bundled directly inside the CLI. When an MCP Apps host calls standard Scout tools (`ask`, `session_radar`, `message_inbox`, `scua_screenshot`, `decision_read`, `board_read`, `show`, `artifact_view`), the host renders live interactive cards inline or in a persistent side pane. CLI and TUI hosts ignore `_meta.ui` and receive the same plain-text and `structuredContent` receipts with zero UI overhead.

```text
                           plugins/shared/  (single canonical source)
                              │  bun run build:plugins / deploy:plugins
   ┌──────────────┬───────────┼───────────┬──────────┬──────────┬──────────┬──────────┐
   ▼              ▼           ▼           ▼          ▼          ▼          ▼          ▼
antigravity  claude-code  claude-desk  t3-code    cursor     codex     opencode    hermes
profile: ui  profile: ui  profile: ui  profile:ui profile:ui codex     cli         cli
   └──────────────┴───────────┴───────────┴──────────┴──────────┴──────────┴──────────┘
                                          │ stdio
                                          ▼
                                     scout mcp
                        8 ui://scout/* SEP-1865 MCP Apps
                    13 zero-token app-only snapshot/control tools
```

## Available MCP Apps

All eight HTML apps live in [`packages/cli/src/mcp/apps/`](../packages/cli/src/mcp/apps), share one graphite hairline CSS system with light and dark theme parity, and bundle into `generated-apps.ts` with zero external runtime dependencies.

| Resource URI | Attached tools | What it renders |
| --- | --- | --- |
| `ui://scout/flight-tail.html` | `ask`, `flight_get`, `wait` | Live task lifecycle stepper, harness and host pills, zero-token tail polling, prompt disclosure, inline file previews, embedded Follow drawer, one-click cancel, and follow-up dock. |
| `ui://scout/radar.html` | `session_radar`, `session_peek`, `host_list` | Local, Fleet, and Mesh Hosts switcher, grouped session ledger (waiting on operator, working now, recent), expandable session briefs, editor tab links for touched files, and quick ask dock. |
| `ui://scout/rooms.html` | `message_inbox`, `message_channel`, `broker_feed`, `room_read`, `room_convene`, `chat_status`, `chat_catch_up` | Inbox, channel, broker feed, and enrolled Hosted Chat switcher, threaded message stream, Pull-to-chat context action, and inline reply dock. |
| `ui://scout/viewport.html` | `scua_status`, `scua_drive_status`, `scua_screenshot`, `scua_layer_snapshot`, `scua_wm_windows` | Inline capture viewer with click-to-target coordinate crosshair, drive lease supervision strip, scaled 2D Window Stage map, and one-click PiP, Release, and Undo WM actions. |
| `ui://scout/decision.html` | `decision_read` | Open and settled operator decision cards with option answer buttons and context attach. |
| `ui://scout/board.html` | `board_read` | Scout's own board: one column for each station of a work lifecycle, and on each card the owner, who holds the lease and how long it has left, the active flight, and a link to the work item. Read-only. `board_read` is in the `tasks` tool group, which every generated plugin loads. |
| `ui://scout/show-preview.html` | `show` | Interactive Atlas (`*.arc.json`) SVG diagrams with clickable source nodes, paired before/after wipe slider (`<stem>-before.*` and `<stem>-after.*`), images, code previews, and review questions. |
| `ui://scout/artifacts.html` | `artifact_view` (`aux_pane` and `global` entrypoints) | Persistent **Scout** Control Plane side pane and sidebar with lazy-loaded tabs: Overview, Radar, Flights, Rooms, Decisions, Previews, and Desktop. |

## Zero-token app-only tools

Interactive refresh, peek, preview, reply, and operator controls run through app-only tools (`_meta.ui.visibility = ["app"]`), listed in `SCOUT_MCP_APP_BACKING_TOOLS` (`@openscout/protocol`) and registered in the default profile. Models never see these tools in their tool list, and UI updates consume zero LLM tokens. They keep these wire names because built app bundles call them:

- `scout_flight_tail`, `scout_flight_cancel`, `scout_artifact_preview`
- `scout_work_snapshot`, `scout_work_open`
- `scout_radar_snapshot`, `scout_session_peek`
- `scout_rooms_snapshot`, `scout_rooms_reply`
- `scout_viewport_snapshot`, `scout_viewport_control`
- `scout_decisions_snapshot`
- `scout_board_snapshot`

## Profiles: UI hosts vs. CLI hosts

Configure `OPENSCOUT_MCP_PROFILE` based on whether the host renders SEP-1865 UI resources:

| Host class | Profile | Behavior |
| --- | --- | --- |
| UI hosts (Claude Desktop, Claude Code, T3 Code, Cursor, Scout Desktop) | `default,chat,routing,operator,apps,tasks` | Exposes `artifact_view` side-pane entrypoints alongside inline `_meta.ui` cards, and Scout's board. |
| Codex | `default,chat,routing,operator,tasks` | The CLI profile's tools. Codex renders the inline cards, including the board page. |
| CLI and TUI hosts (OpenCode, Hermes, headless agents) | `default,chat,routing,operator,tasks` | Keeps context lean; tools still return full plain-text and `structuredContent` receipts. |

The `tasks` group is Scout's board: `board_read`, `board_plan`, `task_claim`, `task_checkpoint`, `task_renew` and `task_release`. It is what `/board` uses in every generated plugin. The Vercel Board viewer (`show_board_inline`, `view_board`, `vb_*`) is the separate `board` group, which no generated plugin loads. The Antigravity plugin is listener-only and ships no Scout MCP profile.

## Single-source ADE plugins and deployment wrapper

All eight ADE plugin packages are generated from [`plugins/shared/`](../plugins/shared) so manifests, rules, skills, and lifecycle hooks stay in lockstep across hosts. Use `bun run deploy:plugins` (or `scout mcp install --host <target>`) to deploy across every detected host on your machine. See [`plugins/README.md`](../plugins/README.md) for the full target matrix.

```bash
bun run build:plugins
bun run deploy:plugins --dry-run
```

## Hosting Scout MCP Apps in your own client

Any SEP-1865 host can render Scout's `ui://scout/*` resources:

1. Spawn `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps`.
2. Call `resources/list` and `tools/list` to discover `ui://` URIs and `_meta.ui.resourceUri` tool bindings.
3. Load the HTML document via `resources/read` inside a sandboxed iframe (`sandbox="allow-scripts"`).
4. Bridge JSON-RPC over `postMessage` (`ui/initialize`, `ui/notifications/tool-input`, `ui/notifications/tool-result`, `tools/call`, `ui/message`, `ui/update-model-context`, `ui/open-link`, `ui/notifications/size-changed`).

Scout Desktop and Scout Web use this exact pattern through their native `<McpAppFrame />` host component and `/api/mcp-apps/*` proxy.

## Developing and testing

```bash
# Re-bundle the 8 ui://scout/* single-file HTML apps
bun packages/cli/src/mcp/apps/build-apps.ts

# Regenerate all 8 ADE plugin folders from plugins/shared/
bun run build:plugins

# Preview or deploy across every detected local ADE
bun run deploy:plugins --dry-run

# Typecheck and run MCP Apps + plugin generator + host installer tests
bun run --cwd packages/cli check
bun test packages/cli/src/mcp/mcp-apps.test.ts scripts/build-plugins.test.ts packages/cli/src/cli/commands/mcp-install.test.ts

# Rebuild the CLI distribution bundle
bun run --cwd packages/cli build
```

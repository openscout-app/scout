# Scout MCP Apps and ADE plugins

`scout mcp` ships seven interactive **SEP-1865 MCP Apps** (`ui://scout/*`) bundled directly inside the CLI. When an MCP Apps host calls standard Scout tools (`ask`, `sessions_radar`, `messages_inbox`, `scua_screenshot`, `decision_read`, `show`, `scout_artifacts`), the host renders live interactive cards inline or in a persistent side pane. CLI and TUI hosts ignore `_meta.ui` and receive the same plain-text and `structuredContent` receipts with zero UI overhead.

```text
                           plugins/shared/  (single canonical source)
                              │  bun run build:plugins / deploy:plugins
   ┌──────────────┬───────────┼───────────┬──────────┬──────────┬──────────┬──────────┐
   ▼              ▼           ▼           ▼          ▼          ▼          ▼          ▼
antigravity  claude-code  claude-desk  t3-code    cursor     codex     opencode    hermes
profile: ui  profile: ui  profile: ui  profile:ui profile:ui cli       cli         cli
   └──────────────┴───────────┴───────────┴──────────┴──────────┴──────────┴──────────┘
                                          │ stdio
                                          ▼
                                     scout mcp
                        7 ui://scout/* SEP-1865 MCP Apps
                    10 zero-token app-only snapshot/control tools
```

## Available MCP Apps

All seven HTML apps live in [`packages/cli/src/mcp/apps/`](../packages/cli/src/mcp/apps), share one graphite hairline CSS system with light and dark theme parity, and bundle into `generated-apps.ts` with zero external runtime dependencies.

| Resource URI | Attached tools | What it renders |
| --- | --- | --- |
| `ui://scout/flight-tail.html` | `ask`, `invocations_get`, `invocations_wait` | Live task lifecycle stepper, harness and host pills, zero-token tail polling, prompt disclosure, inline file previews, embedded Follow drawer, one-click cancel, and follow-up dock. |
| `ui://scout/radar.html` | `sessions_radar`, `session_peek`, `hosts_list` | Local, Fleet, and Mesh Hosts switcher, grouped session ledger (waiting on operator, working now, recent), expandable session briefs, editor tab links for touched files, and quick ask dock. |
| `ui://scout/rooms.html` | `messages_inbox`, `messages_channel`, `broker_feed`, `rooms_read`, `rooms_convene`, `chat_status`, `chat_catch_up` | Inbox, channel, broker feed, and enrolled Hosted Chat switcher, threaded message stream, Pull-to-chat context action, and inline reply dock. |
| `ui://scout/viewport.html` | `scua_status`, `scua_drive_status`, `scua_screenshot`, `scua_layer_snapshot`, `scua_wm_windows` | Inline capture viewer with click-to-target coordinate crosshair, drive lease supervision strip, scaled 2D Window Stage map, and one-click PiP, Release, and Undo WM actions. |
| `ui://scout/decision.html` | `decision_read` | Open and settled operator decision cards with option answer buttons and context attach. |
| `ui://scout/show-preview.html` | `show` | Interactive Atlas (`*.arc.json`) SVG diagrams with clickable source nodes, paired before/after wipe slider (`<stem>-before.*` and `<stem>-after.*`), images, code previews, and review questions. |
| `ui://scout/artifacts.html` | `scout_artifacts` (`aux_pane` and `global` entrypoints) | Persistent **Scout** Control Plane side pane and sidebar with lazy-loaded tabs: Overview, Radar, Flights, Rooms, Decisions, Previews, and Desktop. |

## Zero-token app-only tools

Interactive refresh, peek, preview, reply, and operator controls run through app-only tools (`_meta.ui.visibility = ["app"]`) grouped under `LOCAL_MCP_TOOL_GROUPS.apps`. Models never see these tools in their tool list, and UI updates consume zero LLM tokens:

- `scout_flight_tail`, `scout_flight_cancel`, `scout_artifact_preview`
- `scout_radar_snapshot`, `scout_session_peek`
- `scout_rooms_snapshot`, `scout_rooms_reply`
- `scout_viewport_snapshot`, `scout_viewport_control`
- `scout_decisions_snapshot`

## Profiles: UI hosts vs. CLI hosts

Configure `OPENSCOUT_MCP_PROFILE` based on whether the host renders SEP-1865 UI resources:

| Host class | Profile | Behavior |
| --- | --- | --- |
| UI hosts (Antigravity, Claude Desktop, Claude Code UI, T3 Code, Cursor, Scout Desktop) | `default,chat,routing,operator,apps` | Exposes `scout_artifacts` side-pane entrypoints and app-only snapshot/control tools alongside inline `_meta.ui` cards. |
| CLI and TUI hosts (Codex CLI, OpenCode, Hermes, headless agents) | `default,chat,routing,operator` | Keeps context lean without app-only tools; tools still return full plain-text and `structuredContent` receipts. |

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
# Re-bundle the 7 ui://scout/* single-file HTML apps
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

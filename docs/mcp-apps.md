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

All eight pages live in [`packages/cli/src/mcp/apps/`](../packages/cli/src/mcp/apps) and bundle into single-file HTML under `apps/html/` with no external dependencies. Each page is a small card on one shared frame (`card.ts`, `card-css.ts`): it takes colour, type and corners from the host's theme variables, falls back to Scout's graphite palette in light and dark, draws on a transparent background, sizes itself to its content, and shows at most two actions. Each card links into Scout's web app for the full view.

| Resource URI | Attached tools | What the card shows |
| --- | --- | --- |
| `ui://scout/flight-tail.html` | `ask`, `work_start`, `flight_get`, `wait` | Where an ask is: Sent, Picked up, Working, Done; the last three events; the answer or error once it finishes. It follows the ask live. Cancel shows while the ask is queued or waking. Open work. |
| `ui://scout/radar.html` | `session_radar`, `session_peek`, `host_list` | Sessions that need the operator, then sessions working, at most five rows. Pick a row and Peek for a short brief (goal, blockers, last steps). Refresh rereads that session, including on a remote host. For `host_list`, which machines answer. |
| `ui://scout/rooms.html` | `message_inbox`, `message_channel`, `broker_feed`, `room_read`, `room_convene`, `chat_status`, `chat_catch_up` | The five latest messages, or the rooms an agent listens to with unread counts. Channel reads show the resolved name and conversation ID. Refresh repeats the requested channel read; failures are distinct from empty history. Replies go through the chat. |
| `ui://scout/viewport.html` | `scua_status`, `scua_drive_status`, `scua_screenshot`, `scua_layer_snapshot`, `scua_wm_windows` | One capture with its caption, one status line, the drive leases, or the windows. No actions. |
| `ui://scout/decision.html` | `decision_read` | The first open operator decision: the question, why it is asked, and each option with what it does. A settled decision shows its answer. Discuss takes it to the chat; Open inbox goes to where Scout records the answer. |
| `ui://scout/board.html` | `board_read` | Scout's own board filtered to Ready, Blocked or Claimed, with counts and five cards. Pick a ready card and Claim asks Claude to claim it for 15 minutes. `board_read` is in the `tasks` tool group, which every generated plugin loads. |
| `ui://scout/show-preview.html` | `show` | Publications show the title, Show ID, first block and one question. Looks good replies in chat; Open page appears when there’s a URL. In Codex Canvas, only Send to chat sends feedback. Remove and restore show the ID, item count and outcome (dry run, applied or unchanged) without review actions. |
| `ui://scout/artifacts.html` | `artifact_view` (`aux_pane` and `global` entrypoints) | An overview of this machine: how many sessions need the operator, how many are working, open decisions and previews, and the three latest asks and previews. |

Card results carry `_meta["openscout/build"]` (`live` or `dev`, and the version), which the card shows in its footer, and, where web links are enabled, `_meta["openscout/web"]`, the web origin of the instance that answered, so links open the right Scout. When the Scout runtime does not answer, the result carries `_meta["openscout/runtime"] = "unavailable"` and the card shows how to install and start Scout instead of an error.

## Zero-token app-only tools

Interactive refresh, peek, preview, reply, and operator controls run through app-only tools (`_meta.ui.visibility = ["app"]`), listed in `SCOUT_MCP_APP_BACKING_TOOLS` (`@openscout/protocol`) and registered in the default profile. Models never see these tools in their tool list, and UI updates consume zero LLM tokens. They keep these wire names because built app bundles call them:

- `scout_flight_tail`, `scout_flight_cancel`, `scout_artifact_preview`
- `scout_work_snapshot`, `scout_work_open`
- `scout_radar_snapshot`, `scout_session_peek`
- `scout_rooms_snapshot`, `scout_rooms_reply`
- `scout_viewport_snapshot`, `scout_viewport_control`
- `scout_decisions_snapshot`
- `scout_board_snapshot`

The cards call `scout_flight_tail`, `scout_flight_cancel`, `scout_work_open`, `scout_radar_snapshot`, `scout_session_peek`, `scout_rooms_snapshot` and `scout_board_snapshot`. The other app-only tools stay for clients that use them.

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

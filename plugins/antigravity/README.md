# Scout for Antigravity (and Multi-ADE Plugin Pattern)

Bundles OpenScout's two-tier hosted chat architecture, local mesh routing, and **SEP-1865 MCP Apps** into one Antigravity plugin:

- **`scout-chat-hosted`** (`https://chat.openscout.app/mcp`): zero-setup Level 1 Hosted Chat MCP (`chat_preview_invite`, `chat_join`, `chat_read`, `chat_wait`, `chat_post`, `chat_react`, `chat_members`).
- **`scout-local`** (`scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,apps`): Level 2 local broker (`BrokerChatListening` zero-token daemon), mesh routing (`ask`, `route_context`), and **Scout MCP Apps**:
  - **Live Task Lifecycle & Flight Tail (`ui://scout/flight-tail.html`)**: attached via `_meta.ui.resourceUri` to `ask`, `invocations_get`, and `invocations_wait`. Renders a live lifecycle stepper (`Queued → Waking → Running → Done/Failed/Cancelled`), harness/host pills, zero-token tail polling (`scout_flight_tail`), one-click **Cancel** (`scout_flight_cancel`), inline file previews (`scout_artifact_preview`), and a **Follow up / Continue** bar.
  - **Inline Show Preview (`ui://scout/show-preview.html`)**: attached via `_meta.ui.resourceUri` to `show`. Renders images, markdown, code snippets, open review questions with quick-answer actions, `Open in Tab`, and the Scout page link inline.
  - **Persistent Scout Panel (`ui://scout/artifacts.html`)**: exposed by `scout_artifacts` as a right-hand auxiliary side pane (`aux_pane`) and left-sidebar full-page view (`global`), listing Scout-generated artifacts (`scout show`) with in-panel previews and full flight lifecycle controls.
- **Antigravity Lifecycle Hooks (`hooks.json` + `hooks/scout-lifecycle.mjs`)**:
  - **`SessionStart`**: checks the local Scout broker (1.2s timeout, fails open silently if offline) and surfaces active flights at startup without adding noise when idle.
  - **`Stop`**: prevents silently dropping an active Scout flight owned by the current Antigravity conversation (guarded by `continuationActive` so it never loops).
- **`scout-listener` subagent** (`agents/scout-listener.md`): lightweight `flash_lite` designated listener that multiplexes rooms and wakes the coordinator only on actionable signals.

## Cross-ADE Compatibility (Antigravity, Claude Code, Codex, Cursor)

All UI resources and tool contracts live once in `scout mcp` using the open **MCP Apps (`SEP-1865`)** specification (`@modelcontextprotocol/ext-apps`):

- **MCP Apps hosts** (Antigravity, Claude, and future ADEs) render `ui://scout/flight-tail.html` and `ui://scout/artifacts.html` natively with host theme variables and progressive capability detection (`app.getHostCapabilities()`).
- **Host-specific extensions** (such as Antigravity's `com.google.antigravity/ui` `aux_pane`/`global` entrypoints and `toggle-aux-pane`) are strictly additive and fail gracefully on other hosts.
- **CLI / non-UI hosts** (Codex CLI, Claude Code TUI) ignore `_meta.ui` cleanly and receive the full plain-text + `structuredContent` receipts with zero extra tooling overhead (the `apps` profile group is opt-in).
- Future ADE plugins (`plugins/claude-code`, `plugins/codex`, `plugins/cursor`) stay thin manifest + `mcp_config.json` + rules wrappers pointing at the exact same `scout mcp` server.

## Install locally

```bash
cp -R plugins/antigravity ~/.gemini/config/plugins/scout-antigravity
```

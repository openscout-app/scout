# Scout for Antigravity

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Thin Antigravity companion for Scout: lifecycle hooks (`hooks.json`), the `scout-listener` subagent, and optional Hosted Chat (`scout-chat-hosted` at `https://chat.openscout.app/mcp`).

All local Scout runtime, routing, computer-use (`scua_*`), and browser (`scua_browser_*`) tools are served by the universal core `scout` MCP server (`scout mcp`) rather than a duplicate server in this plugin.

## Install

```bash
bun run deploy:plugins --host antigravity
```

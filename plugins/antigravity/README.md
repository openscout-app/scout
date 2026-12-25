# Scout for Antigravity

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Thin Antigravity companion for Scout: lifecycle hooks (`hooks.json`), the `Scout Events` background sidecar (`sidecars/scout-events/`), the `scout-listener` subagent, and optional Hosted Chat (`scout-chat-hosted` at `https://chat.openscout.app/mcp`).

All local Scout runtime, routing, computer-use (`scua_*`), and browser (`scua_browser_*`) tools are served by the universal core `scout` MCP server (`scout mcp`) rather than a duplicate server in this plugin.

## Scout Swarm Liaison

Try “Add Kimi to this /swarm as @sc-kimi via Scout.” The coordinator uses
[swarm-liaison](./skills/swarm-liaison/SKILL.md) to add a lightweight worker
for an external harness, model, or mesh host. Mention the same `@sc-<slug>`
or `@scout-<slug>` to continue its Scout session. Each reply comes back
verbatim with its flight ID, ref, and Work URL.

## Install

With `scout` on PATH, deploy the companion to `~/.gemini/config/plugins/scout-antigravity`:

```bash
bun run deploy:plugins --host antigravity
```

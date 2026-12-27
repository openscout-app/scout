# Scout for Antigravity

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Single canonical Antigravity plugin for Scout (`~/.gemini/config/plugins/scout`): bundles the `scout` MCP server (`scout mcp`), optional Hosted Chat (`scout-chat-hosted` at `https://chat.openscout.app/mcp`), lifecycle hooks (`hooks.json`), the `Scout Events` background sidecar (`sidecars/scout-events/`), `scout-liaison` and `scout-listener` subagents, `scout`/`show`/`scout-listener`/`swarm-liaison` skills, and ACP + `/swarm` rules.

## Install

With `scout` on PATH, install or sync to `~/.gemini/config/plugins/scout` (and remove any retired `scout-antigravity` duplicate or standalone `scout` entry in `~/.gemini/config/mcp_config.json`):

```bash
scout setup antigravity --plugin
# or from a local scout checkout:
bun run deploy:plugins --host antigravity
```

Evergreen setup guide: https://openscout.app/agy/agents.md

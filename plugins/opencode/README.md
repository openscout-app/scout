# Scout for OpenCode

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: four core inline views (Board, Radar, Inbox, Show), one composable Gen-UI `view` surface, six always-on MCP prompts (/scout, /board, /radar, /inbox, /brief, /show), and cross-harness coordination.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,tasks`

## Install

```bash
scout mcp install --host opencode
```

Merges `mcp.scout` into `~/.config/opencode/opencode.json`. OpenCode also reads skills from `~/.config/opencode/skills/` and `~/.agents/skills/`.

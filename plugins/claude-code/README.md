# Scout for Claude Code

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: four core inline views (Board, Radar, Inbox, Show), one composable Gen-UI `view` surface, six always-on MCP prompts (/scout, /board, /radar, /inbox, /brief, /show), and cross-harness coordination.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps,tasks`

## Install

```bash
claude plugin install ./plugins/claude-code
```

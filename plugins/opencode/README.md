# Scout for OpenCode

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: live SEP-1865 MCP Apps for Session Radar & Mesh, Flights, Rooms & Inbox, Computer Viewport & Window Stage, Operator Decisions, Atlas/Before-After Show Previews, and the persistent Scout Control Plane.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,tasks`

## Install

```bash
scout mcp install --host opencode
```

Merges `mcp.scout` into `~/.config/opencode/opencode.json`. OpenCode also reads skills from `~/.config/opencode/skills/` and `~/.agents/skills/`.

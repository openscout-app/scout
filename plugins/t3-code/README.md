# Scout for T3 Code

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: coordinate Scout Swarms and Scout Boards across harnesses and mesh hosts, with live SEP-1865 MCP Apps for Work & Swarms, Scout Board, Session Radar & Mesh, Rooms & Inbox, Computer Viewport, Operator Decisions, Show Previews, and the Scout Control Plane.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps,tasks`

## Install

```bash
scout mcp install --host t3
```

Merges `mcpServers.scout` into `~/.t3/userdata/settings.json` with the full UI profile (`OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps,tasks`) while preserving your existing T3 Code providers and settings.

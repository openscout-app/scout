# Scout for Claude Desktop

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: live SEP-1865 MCP Apps for Session Radar & Mesh, Flights, Rooms & Inbox, Computer Viewport & Window Stage, Operator Decisions, Atlas/Before-After Show Previews, and the persistent Scout Control Plane.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps,tasks`

## Install

```bash
scout mcp install --host claude-desktop
```

Claude Desktop renders all 7 bundled `ui://scout/*` SEP-1865 MCP Apps natively. `manifest.json` also conforms to the `.mcpb` Desktop Extension spec v0.3.

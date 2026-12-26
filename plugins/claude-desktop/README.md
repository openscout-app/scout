# Scout for Claude Desktop

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: coordinate Scout Swarms and Scout Boards across harnesses and mesh hosts, with live SEP-1865 MCP Apps for Work & Swarms, Scout Board, Session Radar & Mesh, Rooms & Inbox, Computer Viewport, Operator Decisions, Show Previews, and the Scout Control Plane.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,apps,tasks`

## Install

```bash
scout mcp install --host claude-desktop
```

Claude Desktop renders all 7 bundled `ui://scout/*` SEP-1865 MCP Apps natively. `manifest.json` also conforms to the `.mcpb` Desktop Extension spec v0.3.

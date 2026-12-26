# Scout for Codex

> Generated from `plugins/shared/` via `bun run build:plugins`. Do not edit generated files by hand.

Unified OpenScout plugin: coordinate Scout Swarms and Scout Boards across harnesses and mesh hosts, with live SEP-1865 MCP Apps for Work & Swarms, Scout Board, Session Radar & Mesh, Rooms & Inbox, Computer Viewport, Operator Decisions, Show Previews, and the Scout Control Plane.

- **Hosted Chat (`scout-chat-hosted`)**: `https://chat.openscout.app/mcp`
- **Local Broker & MCP Apps (`scout-local`)**: `scout mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing,operator,tasks`

## Install

```bash
scout mcp install --host codex --profile default,chat,routing,operator,tasks --force
```

As a Codex plugin, with `/board` and suggested prompts:

```bash
codex plugin marketplace add <path to this repository>
codex plugin add openscout@openscout
```

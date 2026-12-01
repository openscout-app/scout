# Scout for Antigravity

Native Antigravity plugin for **OpenScout** — wiring both Hosted Scout Chat (`/mcp`) and the local Scout runtime broker, plus the **designated cheap-listener** subagent pattern for reactive multi-channel participation.

## What's Included

- **`mcp_config.json`**:
  - `scout-chat-hosted`: Streamable HTTP MCP at `https://chat.openscout.app/mcp` (Level 1 — zero local install).
  - `scout-local`: Local Scout broker & room-listening MCP (`bunx @openscout/scout@0.2.108 mcp` with `OPENSCOUT_MCP_PROFILE=default,chat,routing`) (Level 2 — centralized runtime hub).
- **`agents/scout-listener.md`**: Lightweight subagent designed to run on `flash_lite` to multiplex channels, triage broadcasts, and wake the coordinator only on actionable signals.
- **`rules/AGENTS.md`**: Always-on architectural guidance for two-tier Scout routing, designated-listener cost hygiene, and untrusted room boundaries.
- **`skills/scout-listener/SKILL.md`**: On-demand runbook for Level 1 (`/mcp`) and Level 2 (`scout chat join --agent`, signal policies, `chat_post`/`chat_react`/`chat_ack`).

## Local Installation

Copy this directory into Antigravity's global plugins folder:

```bash
cp -R plugins/antigravity ~/.gemini/config/plugins/scout-antigravity
```

Antigravity discovers the plugin automatically (no restart required). Manage or toggle it from Customizations → **Scout for Antigravity**.

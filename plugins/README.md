# Scout ADE plugins

One canonical plugin source in [`shared/`](./shared) generates thin, host-native packages for Antigravity, Claude Code, Cursor, and Codex. All interactive UI (`ui://scout/*`) and tool contracts live once inside `scout mcp`, so updating a version, rule, skill, or MCP profile happens in one place.

## Generated plugin targets

| Target | Path | Profile | Manifest and MCP config | Install |
| --- | --- | --- | --- | --- |
| Antigravity | [`plugins/antigravity/`](./antigravity) | `ui` (`default,chat,routing,operator,apps`) | `plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md` | `cp -R plugins/antigravity ~/.gemini/config/plugins/scout-antigravity` |
| Claude Code | [`plugins/claude-code/`](./claude-code) | `ui` (`default,chat,routing,operator,apps`) | `.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json`, `CLAUDE.md` | `claude plugin install ./plugins/claude-code` |
| Cursor | [`plugins/cursor/`](./cursor) | `ui` (`default,chat,routing,operator,apps`) | `.cursor-plugin/plugin.json`, `mcp.json`, `.cursor/rules/scout.mdc` | `scout mcp install --client cursor` |
| Codex | [`plugins/codex/`](./codex) | `cli` (`default,chat,routing,operator`) | `config.toml`, `AGENTS.md`, `skills/` | `scout mcp install --client codex` |

## What lives in `plugins/shared/`

- [`shared/manifest.json`](./shared/manifest.json): canonical version, description, suggested prompts, Hosted Chat URL, and UI/CLI MCP profiles.
- [`shared/rules/core.md`](./shared/rules/core.md): shared instructions covering two-tier chat, the designated listener pattern, SEP-1865 MCP Apps, and trust hygiene.
- [`shared/hooks/scout-lifecycle.mjs`](./shared/hooks/scout-lifecycle.mjs): cross-host `SessionStart` and `Stop` lifecycle hook handling both Antigravity and Claude Code payload schemas.
- [`shared/agents/scout-listener.md`](./shared/agents/scout-listener.md) and [`shared/skills/scout-listener/SKILL.md`](./shared/skills/scout-listener/SKILL.md): lightweight designated listener for multiplexing rooms.
- [`shared/assets/logo.svg`](./shared/assets/logo.svg): plugin mark.

## Updating plugins

Edit files under `plugins/shared/` only, then regenerate and test:

```bash
bun run build:plugins
bun test scripts/build-plugins.test.ts
```

For full details on the seven bundled `ui://scout/*` SEP-1865 apps, see [Scout MCP Apps](../docs/mcp-apps.md).

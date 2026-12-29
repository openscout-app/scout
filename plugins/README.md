# Scout ADE plugins

One canonical plugin source in [`shared/`](./shared) generates thin, host-native packages for **all 8 core ADEs**, and one deployment wrapper (`bun run deploy:plugins` / `scout mcp install`) deploys them across every installed host on your machine. All interactive UI (`ui://scout/*`) and tool contracts live once inside `scout mcp`, so updating a version, rule, skill, or MCP profile happens in one place.

## Generated plugin targets

| Target | Path | Profile | Native format | Install / Deploy |
| --- | --- | --- | --- | --- |
| **Antigravity** | [`plugins/antigravity/`](./antigravity) | `default` | `plugin.json`, `mcp_config.json`, `hooks.json`, `sidecars/scout-events`, `rules/AGENTS.md` | `scout setup antigravity --plugin` (or `bun run deploy:plugins --host antigravity`) |
| **Claude Code** | [`plugins/claude-code/`](./claude-code) | `ui` (`+apps`) | `.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json`, `CLAUDE.md` | `claude plugin install ./plugins/claude-code` |
| **Claude Desktop** | [`plugins/claude-desktop/`](./claude-desktop) | `ui` (`+apps`) | `manifest.json` (`.mcpb` v0.3), `claude_desktop_config.json`, `skills/` | `scout mcp install --host claude-desktop` |
| **T3 Code** | [`plugins/t3-code/`](./t3-code) | `ui` (`+apps`) | `settings.json` (`~/.t3/userdata/settings.json`), `AGENTS.md`, `skills/` | `scout mcp install --host t3` |
| **Cursor** | [`plugins/cursor/`](./cursor) | `ui` (`+apps`) | `.cursor-plugin/plugin.json`, `mcp.json`, `.cursor/rules/scout.mdc` | `scout mcp install --host cursor` |
| **Codex** | [`plugins/codex/`](./codex) | `codex` (`cli`) | `.codex-plugin/plugin.json`, `.mcp.json`, `config.toml`, `AGENTS.md`, `skills/` (with `/board`) | `codex plugin add openscout@openscout` or `scout mcp install --host codex` |
| **OpenCode** | [`plugins/opencode/`](./opencode) | `cli` | `opencode.json` (`mcp`), `AGENTS.md`, `.opencode/skills/` | `scout mcp install --host opencode` |
| **Hermes** | [`plugins/hermes/`](./hermes) | `cli` | `config.yaml` (`mcp_servers`), `AGENTS.md`, `skills/` | `scout mcp install --host hermes` |

UI profile: `default,chat,routing,operator,apps,tasks` (adds `artifact_view` for SEP-1865 MCP Apps hosts; the app-only tools are in the default profile).  
CLI profile: `default,chat,routing,operator,tasks` (lean context with full plain-text and `structuredContent` receipts).  
Codex profile: the same tools as the CLI profile. Codex renders the board page inline.  
Every profile carries `tasks`, so `/board` reads Scout's board (`board_read`) and claims its tasks (`task_claim`, `task_renew`, `task_release`). The Vercel Board viewer group `board` is not in any profile: `/vercel-board` covers it. The repository's `.agents/plugins/marketplace.json` lists the Codex plugin.

## One-command deploy across every detected host

```bash
# Preview what would be updated on this machine (writes nothing)
bun run deploy:plugins --dry-run

# Rebuild all 8 targets and deploy plugins, skills, and MCP configs to every detected host
bun run deploy:plugins

# Or target specific hosts directly via the CLI
scout mcp install --host t3 --host claude-desktop --host opencode --host hermes
```

Every config-file installer (`claude-desktop`, `t3`, `cursor`, `opencode`, `hermes`, `zed`) merges only the `scout` server entry, preserves existing keys and YAML/JSONC comments, and saves a `<file>.scout-backup` copy before modifying an existing config.

## What lives in `plugins/shared/`

- [`shared/manifest.json`](./shared/manifest.json): canonical version, description, suggested prompts, Hosted Chat URL, and UI/CLI MCP profiles.
- [`shared/rules/core.md`](./shared/rules/core.md): shared instructions covering two-tier chat, the designated listener pattern, SEP-1865 MCP Apps, and trust hygiene.
- [`shared/hooks/scout-lifecycle.mjs`](./shared/hooks/scout-lifecycle.mjs): cross-host `SessionStart` and `Stop` lifecycle hook handling both Antigravity and Claude Code payload schemas.
- [`shared/agents/scout-listener.md`](./shared/agents/scout-listener.md) and [`shared/skills/scout-listener/SKILL.md`](./shared/skills/scout-listener/SKILL.md): lightweight designated listener for multiplexing rooms.
- [`shared/assets/logo.svg`](./shared/assets/logo.svg): geometric hexagonal Scout mark.
- [`manifest.index.json`](./manifest.index.json): generated machine-readable catalog of all 8 targets.

## Updating plugins

Edit files under `plugins/shared/` only, then regenerate and test:

```bash
bun run build:plugins
bun test scripts/build-plugins.test.ts packages/cli/src/cli/commands/mcp-install.test.ts
```

For full details on the eight bundled `ui://scout/*` SEP-1865 apps, see [Scout MCP Apps](../docs/mcp-apps.md).

## Scout Radar for Claude

[`radar/`](./radar) is written by hand, not generated. It is a Claude Code plugin with one dependency-free Node server that shows which sessions on this machine need you, with or without the Scout runtime. Build it with `bun scripts/build-radar-plugin.ts <new folder>`. Its [README](./radar/README.md) lists every path it reads.

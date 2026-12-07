#!/usr/bin/env bun
/**
 * Generates thin host-specific plugin packages for Antigravity, Claude Code,
 * Cursor, and Codex from the single canonical source in `plugins/shared/`.
 *
 * Run via: `bun run build:plugins`
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface SharedPluginManifest {
  id: string;
  version: string;
  displayName: string;
  description: string;
  license: string;
  author: { name: string; url: string };
  homepage: string;
  repository: string;
  keywords: string[];
  hostedChatUrl: string;
  profiles: { ui: string; cli: string };
  suggestedPrompts: string[];
}

function writeText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, JSON.stringify(value, null, 2) + "\n");
}

function copyTree(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, force: true });
}

function buildMcpServers(manifest: SharedPluginManifest, profile: string) {
  return {
    mcpServers: {
      "scout-chat-hosted": {
        url: manifest.hostedChatUrl,
      },
      "scout-local": {
        command: "scout",
        args: ["mcp"],
        env: {
          OPENSCOUT_MCP_PROFILE: profile,
        },
      },
    },
  };
}

function buildReadme(targetLabel: string, installSnippet: string, manifest: SharedPluginManifest, profile: string): string {
  return `# Scout for ${targetLabel}

> Generated from \`plugins/shared/\` via \`bun run build:plugins\`. Do not edit generated files by hand.

${manifest.description}

- **Hosted Chat (\`scout-chat-hosted\`)**: \`${manifest.hostedChatUrl}\`
- **Local Broker & MCP Apps (\`scout-local\`)**: \`scout mcp\` with \`OPENSCOUT_MCP_PROFILE=${profile}\`

## Install

\`\`\`bash
${installSnippet}
\`\`\`
`;
}

export function generateAllPlugins(repoRoot: string): { targets: string[]; version: string } {
  const sharedDir = join(repoRoot, "plugins", "shared");
  const manifest = JSON.parse(readFileSync(join(sharedDir, "manifest.json"), "utf8")) as SharedPluginManifest;
  const coreRules = readFileSync(join(sharedDir, "rules", "core.md"), "utf8");
  const lifecycleHookSrc = join(sharedDir, "hooks", "scout-lifecycle.mjs");
  const listenerAgentSrc = join(sharedDir, "agents", "scout-listener.md");
  const listenerSkillSrc = join(sharedDir, "skills", "scout-listener");
  const logoSrc = join(sharedDir, "assets", "logo.svg");

  // 1. Antigravity (`plugins/antigravity`)
  const agyDir = join(repoRoot, "plugins", "antigravity");
  writeJson(join(agyDir, "plugin.json"), {
    name: "scout-antigravity",
    displayName: "Scout for Antigravity",
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    repository: manifest.repository,
    suggestedPrompts: manifest.suggestedPrompts,
  });
  writeJson(join(agyDir, "mcp_config.json"), buildMcpServers(manifest, manifest.profiles.ui));
  writeJson(join(agyDir, "hooks.json"), {
    "scout-task-lifecycle": {
      SessionStart: [{ type: "command", command: "node ./hooks/scout-lifecycle.mjs", timeout: 4 }],
      Stop: [{ type: "command", command: "node ./hooks/scout-lifecycle.mjs", timeout: 4 }],
    },
  });
  copyTree(lifecycleHookSrc, join(agyDir, "hooks", "scout-lifecycle.mjs"));
  copyTree(listenerAgentSrc, join(agyDir, "agents", "scout-listener.md"));
  copyTree(listenerSkillSrc, join(agyDir, "skills", "scout-listener"));
  copyTree(logoSrc, join(agyDir, "assets", "logo.svg"));
  writeText(join(agyDir, "rules", "AGENTS.md"), coreRules);
  writeText(
    join(agyDir, "README.md"),
    buildReadme("Antigravity", "cp -R plugins/antigravity ~/.gemini/config/plugins/scout-antigravity", manifest, manifest.profiles.ui),
  );

  // 2. Claude Code (`plugins/claude-code`)
  const claudeDir = join(repoRoot, "plugins", "claude-code");
  writeJson(join(claudeDir, ".claude-plugin", "plugin.json"), {
    name: "openscout",
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    repository: manifest.repository,
    license: manifest.license,
    keywords: manifest.keywords,
  });
  writeJson(join(claudeDir, ".mcp.json"), buildMcpServers(manifest, manifest.profiles.ui));
  writeJson(join(claudeDir, "hooks", "hooks.json"), {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/scout-lifecycle.mjs", timeout: 4 }] }],
      Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/scout-lifecycle.mjs", timeout: 4 }] }],
    },
  });
  copyTree(lifecycleHookSrc, join(claudeDir, "hooks", "scout-lifecycle.mjs"));
  copyTree(listenerAgentSrc, join(claudeDir, "agents", "scout-listener.md"));
  copyTree(listenerSkillSrc, join(claudeDir, "skills", "scout-listener"));
  writeText(join(claudeDir, "CLAUDE.md"), coreRules);
  writeText(
    join(claudeDir, "README.md"),
    buildReadme("Claude Code", "claude plugin install ./plugins/claude-code", manifest, manifest.profiles.ui),
  );

  // 3. Cursor (`plugins/cursor`)
  const cursorDir = join(repoRoot, "plugins", "cursor");
  writeJson(join(cursorDir, ".cursor-plugin", "plugin.json"), {
    name: "openscout",
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    repository: manifest.repository,
    license: manifest.license,
    keywords: manifest.keywords,
    mcpServers: "mcp.json",
  });
  writeJson(join(cursorDir, "mcp.json"), buildMcpServers(manifest, manifest.profiles.ui));
  writeText(
    join(cursorDir, ".cursor", "rules", "scout.mdc"),
    `---\ndescription: OpenScout coordination, MCP Apps, and designated listener rules\nalwaysApply: true\n---\n\n${coreRules}`,
  );
  copyTree(listenerSkillSrc, join(cursorDir, "skills", "scout-listener"));
  writeText(
    join(cursorDir, "README.md"),
    buildReadme("Cursor", "scout mcp install --client cursor", manifest, manifest.profiles.ui),
  );

  // 4. Codex (`plugins/codex`) — CLI profile without app-only UI tool overhead
  const codexDir = join(repoRoot, "plugins", "codex");
  const codexToml = `# Generated from plugins/shared/ via \`bun run build:plugins\`
[mcp_servers.scout-chat-hosted]
url = "${manifest.hostedChatUrl}"

[mcp_servers.scout-local]
command = "scout"
args = ["mcp"]

[mcp_servers.scout-local.env]
OPENSCOUT_MCP_PROFILE = "${manifest.profiles.cli}"
`;
  writeText(join(codexDir, "config.toml"), codexToml);
  writeText(join(codexDir, "AGENTS.md"), coreRules);
  copyTree(listenerSkillSrc, join(codexDir, "skills", "scout-listener"));
  writeText(
    join(codexDir, "README.md"),
    buildReadme("Codex", "scout mcp install --client codex", manifest, manifest.profiles.cli),
  );

  return {
    targets: ["antigravity", "claude-code", "cursor", "codex"],
    version: manifest.version,
  };
}

if (import.meta.main) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const result = generateAllPlugins(repoRoot);
  console.log(`Generated ${result.targets.length} Scout plugins (v${result.version}): ${result.targets.join(", ")}`);
}

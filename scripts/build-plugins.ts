#!/usr/bin/env bun
/**
 * Generates thin host-specific plugin packages for all core ADEs from the
 * single canonical source in `plugins/shared/`:
 *   - Antigravity      (`plugins/antigravity`)
 *   - Claude Code      (`plugins/claude-code`)
 *   - Claude Desktop   (`plugins/claude-desktop`)
 *   - T3 Code          (`plugins/t3-code`)
 *   - Cursor           (`plugins/cursor`)
 *   - Codex            (`plugins/codex`)
 *   - OpenCode         (`plugins/opencode`)
 *   - Hermes           (`plugins/hermes`)
 *
 * Also writes `plugins/manifest.index.json` so `scripts/deploy-plugins.ts`
 * and documentation consume one canonical target matrix.
 *
 * Run via: `bun run build:plugins`
 */
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
  /** Every profile carries `tasks` so `/board` reaches Scout's board; Codex renders its page inline. */
  profiles: { ui: string; cli: string; codex: string };
  suggestedPrompts: string[];
  /** The `interface` block of Codex's `.codex-plugin/plugin.json`: `/board` and its suggested prompts. */
  codex: {
    displayName: string;
    shortDescription: string;
    longDescription: string;
    category: string;
    capabilities: string[];
    brandColor: string;
    defaultPrompt: string[];
  };
}

export interface PluginTargetDescriptor {
  id: string;
  pluginName: string;
  displayName: string;
  path: string;
  profileKind: "ui" | "cli";
  profile: string;
  mcpApps: "native" | "tools-only";
  configFormat: string;
  defaultUserConfig: string;
  installCommand: string;
  mcpInstallHost: string;
  docUrl: string;
}

function unlinkIfSymlink(targetPath: string): boolean {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
  if (!stat.isSymbolicLink()) {
    return false;
  }
  unlinkSync(targetPath);
  return true;
}

function writeText(filePath: string, content: string): void {
  unlinkIfSymlink(filePath);
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, "utf8") === content) return;
    } catch {
      // Rewrite when unreadable.
    }
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, JSON.stringify(value, null, 2) + "\n");
}

export interface BundledPluginSkill {
  id: string;
  relativeSourceDir: string;
}

export const BUNDLED_PLUGIN_SKILLS: readonly BundledPluginSkill[] = [
  { id: "scout", relativeSourceDir: ".agents/skills/scout" },
  { id: "scout-computer", relativeSourceDir: ".agents/skills/scout-computer" },
  { id: "scout-skills", relativeSourceDir: "packages/cli/skills/scout-skills" },
  { id: "scout-swarm", relativeSourceDir: "packages/cli/skills/scout-swarm" },
  { id: "scout-listener", relativeSourceDir: "plugins/shared/skills/scout-listener" },
  { id: "board", relativeSourceDir: "plugins/shared/skills/board" },
  { id: "radar", relativeSourceDir: "plugins/shared/skills/radar" },
  { id: "brief", relativeSourceDir: "plugins/shared/skills/brief" },
  { id: "vercel-board", relativeSourceDir: "plugins/shared/skills/vercel-board" },
];

const ANTIGRAVITY_EXTRA_SKILLS: readonly BundledPluginSkill[] = [
  { id: "show", relativeSourceDir: "plugins/shared/skills/show" },
  { id: "swarm-liaison", relativeSourceDir: "plugins/shared/skills/swarm-liaison" },
];

/** Canonical Antigravity plugin skills: full shared Scout suite plus /show and /swarm liaison. */
export const ANTIGRAVITY_PLUGIN_SKILLS: readonly BundledPluginSkill[] = [
  ...BUNDLED_PLUGIN_SKILLS,
  ...ANTIGRAVITY_EXTRA_SKILLS.filter(
    (extra) => !BUNDLED_PLUGIN_SKILLS.some((base) => base.id === extra.id),
  ),
];

export function pruneUnlistedEntries(dirPath: string, keepNames: ReadonlySet<string>): void {
  if (unlinkIfSymlink(dirPath)) return;
  if (!existsSync(dirPath)) return;
  for (const entry of readdirSync(dirPath)) {
    if (!keepNames.has(entry)) {
      const entryPath = join(dirPath, entry);
      if (!unlinkIfSymlink(entryPath)) {
        rmSync(entryPath, { recursive: true, force: true });
      }
    }
  }
}

export function copyTree(src: string, dest: string): void {
  unlinkIfSymlink(dest);
  const srcStat = statSync(src);
  if (srcStat.isFile()) {
    const srcBytes = readFileSync(src);
    if (existsSync(dest)) {
      try {
        const destStat = lstatSync(dest);
        if (destStat.isDirectory()) {
          rmSync(dest, { recursive: true, force: true });
        } else if (destStat.isFile() && readFileSync(dest).equals(srcBytes)) {
          return;
        }
      } catch {
        // Rewrite when unreadable.
      }
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, srcBytes);
    return;
  }
  if (srcStat.isDirectory()) {
    if (existsSync(dest)) {
      try {
        if (!lstatSync(dest).isDirectory()) {
          unlinkSync(dest);
        }
      } catch {
        // Recreate below.
      }
    }
    mkdirSync(dest, { recursive: true });
    const entries = readdirSync(src);
    pruneUnlistedEntries(dest, new Set(entries));
    for (const entry of entries) {
      copyTree(join(src, entry), join(dest, entry));
    }
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, force: true });
}

/** `/board` is Scout's board and needs the `tasks` profile group. `/vercel-board` is the Vercel Board integration. */
export const BOARD_PLUGIN_SKILL: BundledPluginSkill = { id: "board", relativeSourceDir: "plugins/shared/skills/board" };

export function copyBundledSkills(
  repoRoot: string,
  destSkillsDir: string,
  skills: readonly BundledPluginSkill[] = BUNDLED_PLUGIN_SKILLS,
): string[] {
  const copied: string[] = [];
  for (const skill of skills) {
    copyTree(join(repoRoot, skill.relativeSourceDir), join(destSkillsDir, skill.id));
    copied.push(skill.id);
  }
  return copied;
}

function buildAntigravityMcpServers(manifest: SharedPluginManifest) {
  return {
    mcpServers: {
      scout: {
        command: "scout",
        args: ["mcp"],
        env: {
          OPENSCOUT_HARNESS: "antigravity",
          OPENSCOUT_MCP_PROFILE: manifest.profiles.ui,
        },
      },
      "scout-chat-hosted": {
        url: manifest.hostedChatUrl,
      },
    },
  };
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

function buildReadme(
  targetLabel: string,
  installSnippet: string,
  manifest: SharedPluginManifest,
  profile: string,
  extraNotes?: string,
): string {
  return `# Scout for ${targetLabel}

> Generated from \`plugins/shared/\` via \`bun run build:plugins\`. Do not edit generated files by hand.

${manifest.description}

- **Hosted Chat (\`scout-chat-hosted\`)**: \`${manifest.hostedChatUrl}\`
- **Local Broker & MCP Apps (\`scout-local\`)**: \`scout mcp\` with \`OPENSCOUT_MCP_PROFILE=${profile}\`

## Install

\`\`\`bash
${installSnippet}
\`\`\`
${extraNotes ? `\n${extraNotes.trim()}\n` : ""}`;
}

export function generateAllPlugins(repoRoot: string): {
  targets: string[];
  version: string;
  descriptors: PluginTargetDescriptor[];
} {
  const sharedDir = join(repoRoot, "plugins", "shared");
  const manifest = JSON.parse(readFileSync(join(sharedDir, "manifest.json"), "utf8")) as SharedPluginManifest;
  const coreRules = readFileSync(join(sharedDir, "rules", "core.md"), "utf8");
  const antigravityRules = readFileSync(join(sharedDir, "rules", "antigravity.md"), "utf8");
  const lifecycleHookSrc = join(sharedDir, "hooks", "scout-lifecycle.mjs");
  const listenerAgentSrc = join(sharedDir, "agents", "scout-listener.md");
  const liaisonAgentSrc = join(sharedDir, "agents", "scout-liaison.md");
  const launcherScriptSrc = join(sharedDir, "scripts", "run-scout-mcp.sh");
  const logoSrc = join(sharedDir, "assets", "logo.svg");
  const eventsSidecarSrc = join(sharedDir, "sidecars", "scout-events");

  const descriptors: PluginTargetDescriptor[] = [];

  // 1. Antigravity (`plugins/antigravity`) — single canonical `scout` plugin
  // bundling the `scout` MCP server, lifecycle hooks, `scout-events` sidecar,
  // `scout-liaison` + `scout-listener` agents, skills, and `/swarm` rules.
  const agyDir = join(repoRoot, "plugins", "antigravity");
  writeJson(join(agyDir, "plugin.json"), {
    name: "scout",
    displayName: "Scout",
    version: manifest.version,
    description: "Coordinate with local and mesh coding agents over Scout, run Antigravity over ACP, bring external agents into /swarm with swarm-liaison, and publish work with /show.",
    logo: "assets/logo.svg",
    author: manifest.author,
    homepage: "https://openscout.app/agy",
    repository: manifest.repository,
    license: manifest.license,
    suggestedPrompts: [
      manifest.suggestedPrompts[0]!,
      manifest.suggestedPrompts[2]!,
      "Add Kimi to this /swarm as @sc-kimi via Scout",
    ],
  });
  writeJson(join(agyDir, "mcp_config.json"), buildAntigravityMcpServers(manifest));
  writeJson(join(agyDir, "hooks.json"), {
    "scout-task-lifecycle": {
      SessionStart: [{ type: "command", command: "node ./hooks/scout-lifecycle.mjs --harness antigravity", timeout: 4 }],
      PreInvocation: [{ type: "command", command: "node ./hooks/scout-lifecycle.mjs --harness antigravity", timeout: 4 }],
      Stop: [{ type: "command", command: "node ./hooks/scout-lifecycle.mjs --harness antigravity", timeout: 4 }],
    },
  });
  copyTree(lifecycleHookSrc, join(agyDir, "hooks", "scout-lifecycle.mjs"));
  pruneUnlistedEntries(join(agyDir, "agents"), new Set(["scout-listener.md", "scout-liaison.md"]));
  copyTree(listenerAgentSrc, join(agyDir, "agents", "scout-listener.md"));
  copyTree(liaisonAgentSrc, join(agyDir, "agents", "scout-liaison.md"));
  const agyLauncherDest = join(agyDir, "scripts", "run-scout-mcp.sh");
  copyTree(launcherScriptSrc, agyLauncherDest);
  chmodSync(agyLauncherDest, 0o755);
  const agySidecarDir = join(agyDir, "sidecars", "scout-events");
  const sidecarFiles = ["sidecar.json", "main.mjs", "bridge.mjs"];
  pruneUnlistedEntries(agySidecarDir, new Set(sidecarFiles));
  for (const file of sidecarFiles) {
    copyTree(join(eventsSidecarSrc, file), join(agySidecarDir, file));
  }
  pruneUnlistedEntries(join(agyDir, "skills"), new Set(ANTIGRAVITY_PLUGIN_SKILLS.map((s) => s.id)));
  copyBundledSkills(repoRoot, join(agyDir, "skills"), ANTIGRAVITY_PLUGIN_SKILLS);
  copyTree(logoSrc, join(agyDir, "assets", "logo.svg"));
  writeText(join(agyDir, "rules", "AGENTS.md"), antigravityRules);
  writeText(
    join(agyDir, "README.md"),
    `# Scout for Antigravity

> Generated from \`plugins/shared/\` via \`bun run build:plugins\`. Do not edit generated files by hand.

Single canonical Antigravity plugin for Scout (\`~/.gemini/config/plugins/scout\`): bundles the \`scout\` MCP server (\`scout mcp\` with \`OPENSCOUT_MCP_PROFILE=${manifest.profiles.ui}\` for inline MCP Apps, Scout Board, and the \`Plugins > Scout\` side-pane/sidebar panel), optional Hosted Chat (\`scout-chat-hosted\` at \`${manifest.hostedChatUrl}\`), lifecycle hooks (\`hooks.json\`), the \`Scout Events\` background sidecar (\`sidecars/scout-events/\`), \`scout-liaison\` and \`scout-listener\` subagents, the full shared Scout skill suite plus \`show\` and \`swarm-liaison\`, and ACP + \`/swarm\` rules.

## Install

With \`scout\` on PATH, install or sync to \`~/.gemini/config/plugins/scout\` (and remove any retired \`scout-antigravity\` duplicate or standalone \`scout\` entry in \`~/.gemini/config/mcp_config.json\`):

\`\`\`bash
scout setup antigravity --plugin
# or from a local scout checkout:
bun run deploy:plugins --host antigravity
\`\`\`

Evergreen setup guide: https://openscout.app/agy/agents.md
`,
  );
  descriptors.push({
    id: "antigravity",
    pluginName: "scout",
    displayName: "Antigravity",
    path: "plugins/antigravity",
    profileKind: "ui",
    profile: manifest.profiles.ui,
    mcpApps: "native",
    configFormat: "plugin.json + mcp_config.json + hooks.json + sidecars/scout-events",
    defaultUserConfig: "~/.gemini/config/plugins/scout",
    installCommand: "scout setup antigravity --plugin",
    mcpInstallHost: "antigravity",
    docUrl: "https://openscout.app/agy/agents.md",
  });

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
      SessionStart: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/scout-lifecycle.mjs --harness claude-code", timeout: 4 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/scout-lifecycle.mjs --harness claude-code", timeout: 4 }] }],
      Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/scout-lifecycle.mjs --harness claude-code", timeout: 4 }] }],
    },
  });
  copyTree(lifecycleHookSrc, join(claudeDir, "hooks", "scout-lifecycle.mjs"));
  copyTree(listenerAgentSrc, join(claudeDir, "agents", "scout-listener.md"));
  copyBundledSkills(repoRoot, join(claudeDir, "skills"));
  writeText(join(claudeDir, "CLAUDE.md"), coreRules);
  writeText(
    join(claudeDir, "README.md"),
    buildReadme("Claude Code", "claude plugin install ./plugins/claude-code", manifest, manifest.profiles.ui),
  );
  descriptors.push({
    id: "claude-code",
    pluginName: "scout@openscout",
    displayName: "Claude Code",
    path: "plugins/claude-code",
    profileKind: "ui",
    profile: manifest.profiles.ui,
    mcpApps: "native",
    configFormat: ".claude-plugin/plugin.json + .mcp.json + hooks/hooks.json",
    defaultUserConfig: "~/.claude.json",
    installCommand: "claude plugin install ./plugins/claude-code",
    mcpInstallHost: "claude",
    docUrl: "https://openscout.app/claude/agents.md",
  });

  // 3. Claude Desktop (`plugins/claude-desktop`) — .mcpb Desktop Extension + claude_desktop_config.json
  const claudeDesktopDir = join(repoRoot, "plugins", "claude-desktop");
  writeJson(join(claudeDesktopDir, "manifest.json"), {
    manifest_version: "0.3",
    name: "openscout",
    display_name: "Scout MCP",
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    repository: { type: "git", url: manifest.repository },
    license: manifest.license,
    icon: "assets/logo.svg",
    server: {
      type: "binary",
      entry_point: "scout",
      mcp_config: {
        command: "scout",
        args: ["mcp"],
        env: {
          OPENSCOUT_MCP_PROFILE: manifest.profiles.ui,
        },
      },
    },
    prompts: manifest.suggestedPrompts.map((text, index) => ({
      name: `scout_prompt_${index + 1}`,
      description: text,
      text,
    })),
    compatibility: {
      platforms: ["darwin", "linux"],
    },
  });
  writeJson(join(claudeDesktopDir, "claude_desktop_config.json"), buildMcpServers(manifest, manifest.profiles.ui));
  copyTree(logoSrc, join(claudeDesktopDir, "assets", "logo.svg"));
  copyBundledSkills(repoRoot, join(claudeDesktopDir, "skills"));
  writeText(
    join(claudeDesktopDir, "README.md"),
    buildReadme(
      "Claude Desktop",
      "scout mcp install --host claude-desktop",
      manifest,
      manifest.profiles.ui,
      "Claude Desktop renders all 7 bundled `ui://scout/*` SEP-1865 MCP Apps natively. `manifest.json` also conforms to the `.mcpb` Desktop Extension spec v0.3.",
    ),
  );
  descriptors.push({
    id: "claude-desktop",
    pluginName: "openscout",
    displayName: "Claude Desktop",
    path: "plugins/claude-desktop",
    profileKind: "ui",
    profile: manifest.profiles.ui,
    mcpApps: "native",
    configFormat: "manifest.json (.mcpb v0.3) + claude_desktop_config.json",
    defaultUserConfig: "~/Library/Application Support/Claude/claude_desktop_config.json",
    installCommand: "scout mcp install --host claude-desktop",
    mcpInstallHost: "claude-desktop",
    docUrl: "https://openscout.app/claude-desktop/agents.md",
  });

  // 4. T3 Code (`plugins/t3-code`) — ~/.t3/userdata/settings.json + AGENTS.md + skills
  const t3Dir = join(repoRoot, "plugins", "t3-code");
  writeJson(join(t3Dir, "settings.json"), buildMcpServers(manifest, manifest.profiles.ui));
  writeText(join(t3Dir, "AGENTS.md"), coreRules);
  copyBundledSkills(repoRoot, join(t3Dir, "skills"));
  copyTree(logoSrc, join(t3Dir, "assets", "logo.svg"));
  writeText(
    join(t3Dir, "README.md"),
    buildReadme(
      "T3 Code",
      "scout mcp install --host t3",
      manifest,
      manifest.profiles.ui,
      "Merges `mcpServers.scout` into `~/.t3/userdata/settings.json` with the full UI profile (`OPENSCOUT_MCP_PROFILE=" +
        manifest.profiles.ui +
        "`) while preserving your existing T3 Code providers and settings.",
    ),
  );
  descriptors.push({
    id: "t3-code",
    pluginName: "scout",
    displayName: "T3 Code",
    path: "plugins/t3-code",
    profileKind: "ui",
    profile: manifest.profiles.ui,
    mcpApps: "native",
    configFormat: "settings.json (mcpServers) + AGENTS.md + skills/",
    defaultUserConfig: "~/.t3/userdata/settings.json",
    installCommand: "scout mcp install --host t3",
    mcpInstallHost: "t3",
    docUrl: "https://openscout.app/t3/agents.md",
  });

  // 5. Cursor (`plugins/cursor`)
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
    hooks: "hooks/hooks.json",
  });
  writeJson(join(cursorDir, "mcp.json"), buildMcpServers(manifest, manifest.profiles.ui));
  // Cursor drops `beforeSubmitPrompt` output; use `sessionStart`, `postToolUse`, and `stop` (`followup_message`).
  writeJson(join(cursorDir, "hooks", "hooks.json"), {
    version: 1,
    hooks: {
      sessionStart: [{ command: "node ./hooks/scout-lifecycle.mjs --harness cursor", timeout: 4 }],
      postToolUse: [{ command: "node ./hooks/scout-lifecycle.mjs --harness cursor", timeout: 4 }],
      stop: [{ command: "node ./hooks/scout-lifecycle.mjs --harness cursor", timeout: 4 }],
    },
  });
  copyTree(lifecycleHookSrc, join(cursorDir, "hooks", "scout-lifecycle.mjs"));
  writeText(
    join(cursorDir, ".cursor", "rules", "scout.mdc"),
    `---\ndescription: OpenScout coordination, MCP Apps, and designated listener rules\nalwaysApply: true\n---\n\n${coreRules}`,
  );
  copyBundledSkills(repoRoot, join(cursorDir, "skills"));
  writeText(
    join(cursorDir, "README.md"),
    buildReadme("Cursor", "scout mcp install --host cursor", manifest, manifest.profiles.ui),
  );
  descriptors.push({
    id: "cursor",
    pluginName: "openscout",
    displayName: "Cursor",
    path: "plugins/cursor",
    profileKind: "ui",
    profile: manifest.profiles.ui,
    mcpApps: "native",
    configFormat: ".cursor-plugin/plugin.json + mcp.json + .cursor/rules/scout.mdc",
    defaultUserConfig: "~/.cursor/mcp.json",
    installCommand: "scout mcp install --host cursor",
    mcpInstallHost: "cursor",
    docUrl: "https://openscout.app/cursor/agents.md",
  });

  // 6. Codex (`plugins/codex`) — Scout's board tools, whose board page Codex renders inline.
  // `.codex-plugin/plugin.json` gives Codex the skills (so `/board` autocompletes) and the
  // suggested prompts; `.agents/plugins/marketplace.json` at the repository root lists it.
  const codexDir = join(repoRoot, "plugins", "codex");
  const codexToml = `# Generated from plugins/shared/ via \`bun run build:plugins\`
[mcp_servers.scout-chat-hosted]
url = "${manifest.hostedChatUrl}"

[mcp_servers.scout-local]
command = "scout"
args = ["mcp"]

[mcp_servers.scout-local.env]
OPENSCOUT_MCP_PROFILE = "${manifest.profiles.codex}"
`;
  writeText(join(codexDir, "config.toml"), codexToml);
  writeJson(join(codexDir, ".codex-plugin", "plugin.json"), {
    name: "openscout",
    version: manifest.version,
    description: manifest.description,
    author: { name: manifest.author.name, url: manifest.author.url },
    homepage: manifest.homepage,
    repository: manifest.repository,
    license: manifest.license,
    keywords: manifest.keywords,
    skills: "./skills/",
    mcpServers: "./.mcp.json",
    hooks: "./hooks/hooks.json",
    interface: {
      ...manifest.codex,
      developerName: manifest.author.name,
      websiteURL: manifest.homepage,
      composerIcon: "./assets/logo.svg",
      logo: "./assets/logo.svg",
      screenshots: [],
    },
  });
  writeJson(join(codexDir, ".mcp.json"), buildMcpServers(manifest, manifest.profiles.codex));
  writeJson(join(codexDir, "hooks", "hooks.json"), {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "node ${PLUGIN_ROOT}/hooks/scout-lifecycle.mjs --harness codex", timeout: 4 }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "node ${PLUGIN_ROOT}/hooks/scout-lifecycle.mjs --harness codex", timeout: 4 }] }],
      Stop: [{ hooks: [{ type: "command", command: "node ${PLUGIN_ROOT}/hooks/scout-lifecycle.mjs --harness codex", timeout: 4 }] }],
    },
  });
  copyTree(lifecycleHookSrc, join(codexDir, "hooks", "scout-lifecycle.mjs"));
  writeText(join(codexDir, "AGENTS.md"), coreRules);
  copyBundledSkills(repoRoot, join(codexDir, "skills"));
  copyTree(logoSrc, join(codexDir, "assets", "logo.svg"));
  writeJson(join(repoRoot, ".agents", "plugins", "marketplace.json"), {
    name: "openscout",
    interface: { displayName: manifest.displayName },
    plugins: [
      {
        name: "openscout",
        source: { source: "local", path: "./plugins/codex" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: manifest.codex.category,
      },
    ],
  });
  writeText(
    join(codexDir, "README.md"),
    buildReadme(
      "Codex",
      "scout mcp install --host codex --profile " + manifest.profiles.codex + " --force",
      manifest,
      manifest.profiles.codex,
      "As a Codex plugin, with `/board` and suggested prompts:\n\n```bash\ncodex plugin marketplace add <path to this repository>\ncodex plugin add openscout@openscout\n```",
    ),
  );
  descriptors.push({
    id: "codex",
    pluginName: "scout@openscout",
    displayName: "Codex",
    path: "plugins/codex",
    profileKind: "cli",
    profile: manifest.profiles.codex,
    mcpApps: "native",
    configFormat: ".codex-plugin/plugin.json + .mcp.json + config.toml + AGENTS.md + skills/",
    defaultUserConfig: "~/.codex/config.toml",
    installCommand: "scout mcp install --host codex",
    mcpInstallHost: "codex",
    docUrl: "https://openscout.app/codex/agents.md",
  });

  // 7. OpenCode (`plugins/opencode`) — opencode.json + AGENTS.md + .opencode/skills/
  const opencodeDir = join(repoRoot, "plugins", "opencode");
  writeJson(join(opencodeDir, "opencode.json"), {
    $schema: "https://opencode.ai/config.json",
    mcp: {
      "scout-chat-hosted": {
        type: "remote",
        url: manifest.hostedChatUrl,
        enabled: true,
      },
      "scout-local": {
        type: "local",
        command: ["scout", "mcp"],
        environment: {
          OPENSCOUT_MCP_PROFILE: manifest.profiles.cli,
        },
        enabled: true,
      },
    },
  });
  writeText(join(opencodeDir, "AGENTS.md"), coreRules);
  copyBundledSkills(repoRoot, join(opencodeDir, ".opencode", "skills"));
  writeText(
    join(opencodeDir, "README.md"),
    buildReadme(
      "OpenCode",
      "scout mcp install --host opencode",
      manifest,
      manifest.profiles.cli,
      "Merges `mcp.scout` into `~/.config/opencode/opencode.json`. OpenCode also reads skills from `~/.config/opencode/skills/` and `~/.agents/skills/`.",
    ),
  );
  descriptors.push({
    id: "opencode",
    pluginName: "scout",
    displayName: "OpenCode",
    path: "plugins/opencode",
    profileKind: "cli",
    profile: manifest.profiles.cli,
    mcpApps: "tools-only",
    configFormat: "opencode.json + AGENTS.md + .opencode/skills/",
    defaultUserConfig: "~/.config/opencode/opencode.json",
    installCommand: "scout mcp install --host opencode",
    mcpInstallHost: "opencode",
    docUrl: "https://openscout.app/opencode/agents.md",
  });

  // 8. Hermes (`plugins/hermes`) — config.yaml (mcp_servers) + AGENTS.md + skills/
  const hermesDir = join(repoRoot, "plugins", "hermes");
  const hermesYaml = `# Generated from plugins/shared/ via \`bun run build:plugins\`
# Merge under mcp_servers in ~/.hermes/config.yaml (or run \`scout mcp install --host hermes\`)
mcp_servers:
  scout_chat_hosted:
    url: "${manifest.hostedChatUrl}"
    timeout: 120
  scout_local:
    command: "scout"
    args: ["mcp"]
    env:
      OPENSCOUT_MCP_PROFILE: "${manifest.profiles.cli}"
    timeout: 120
    connect_timeout: 30
`;
  writeText(join(hermesDir, "config.yaml"), hermesYaml);
  writeText(join(hermesDir, "AGENTS.md"), coreRules);
  copyBundledSkills(repoRoot, join(hermesDir, "skills"));
  writeText(
    join(hermesDir, "README.md"),
    buildReadme(
      "Hermes",
      "scout mcp install --host hermes",
      manifest,
      manifest.profiles.cli,
      "Merges `mcp_servers.scout` into `~/.hermes/config.yaml` and preserves existing YAML comments and keys.",
    ),
  );
  descriptors.push({
    id: "hermes",
    pluginName: "hermes-scout",
    displayName: "Hermes",
    path: "plugins/hermes",
    profileKind: "cli",
    profile: manifest.profiles.cli,
    mcpApps: "tools-only",
    configFormat: "config.yaml (mcp_servers) + AGENTS.md + skills/",
    defaultUserConfig: "~/.hermes/config.yaml",
    installCommand: "scout mcp install --host hermes",
    mcpInstallHost: "hermes",
    docUrl: "https://openscout.app/hermes/agents.md",
  });

  writeJson(join(repoRoot, "plugins", "manifest.index.json"), {
    generatedBy: "scripts/build-plugins.ts",
    version: manifest.version,
    hostedChatUrl: manifest.hostedChatUrl,
    profiles: manifest.profiles,
    bundledSkills: BUNDLED_PLUGIN_SKILLS.map((skill) => skill.id),
    targets: descriptors,
  });

  return {
    targets: descriptors.map((d) => d.id),
    version: manifest.version,
    descriptors,
  };
}

if (import.meta.main) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const result = generateAllPlugins(repoRoot);
  console.log(`Generated ${result.targets.length} Scout plugins (v${result.version}): ${result.targets.join(", ")}`);
}

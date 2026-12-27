import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ScoutMcpInstallHost } from "./commands/mcp-install.ts";
import { readZedScoutContextServer } from "./commands/zed-settings.ts";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function config(path: string) {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  return record(path.endsWith(".toml") ? Bun.TOML.parse(text)
    : path.endsWith(".yaml") ? Bun.YAML.parse(text) : Bun.JSONC.parse(text));
}

function optionalConfig(path: string) {
  try { return config(path); } catch { return {}; }
}

function pluginLauncher(host: ScoutMcpInstallHost, command: unknown, args: unknown) {
  if (host === "antigravity") {
    return typeof command === "string"
      && /(?:^|\/)scripts\/run-scout-mcp\.sh$/.test(command)
      && (!args || (Array.isArray(args) && args.length === 0));
  }
  if (!Array.isArray(args)) return false;
  if (host === "claude") {
    return command === "node" && args.length === 1
      && args[0] === "${CLAUDE_PLUGIN_ROOT}/scripts/run-scout-mcp.mjs";
  }
  // Codex inlines the wrapper and passes its filename as bash's $0.
  return host === "codex" && command === "bash" && args.length === 3
    && args[0] === "-c" && args[2] === "run-scout-mcp.sh"
    && typeof args[1] === "string" && /^ *exec scout mcp "\$@" *$/m.test(args[1]);
}

function stdioArgs(args: unknown[]) {
  if (args[0] !== "mcp") return false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--notifications") continue;
    if (args[i] !== "--profile" && args[i] !== "--context-root") return false;
    const value = args[++i];
    if (typeof value !== "string" || !value.trim() || value.startsWith("--")) return false;
  }
  return true;
}

function usable(entry: unknown, pluginHost?: ScoutMcpInstallHost) {
  const server = record(entry);
  if (server.disabled === true || server.enabled === false) return false;
  if (pluginHost && pluginLauncher(pluginHost, server.command, server.args)) return true;
  const command = Array.isArray(server.command) ? server.command[0] : server.command;
  const args = Array.isArray(server.command) ? server.command.slice(1) : server.args;
  // Match the stdio invocation, not a mention of mcp in another command.
  const executable = typeof command === "string" ? command.split(/[\\/]/).pop() : "";
  const argv = Array.isArray(args) ? args : [];
  const packageIndex = argv[0] === "-y" || argv[0] === "--yes" ? 1 : 0;
  const scoutArgs = /^scout(?:\.exe)?$/.test(executable ?? "") ? argv
    : /^(?:npx|bunx)(?:\.cmd|\.exe)?$/.test(executable ?? "") && argv[packageIndex] === "@openscout/scout"
      ? argv.slice(packageIndex + 1) : [];
  return stdioArgs(scoutArgs)
    || (typeof server.url === "string" && /^https?:\/\//.test(server.url));
}

// Hosted chat alone does not supply the local Scout tools.
function localServers(servers: unknown, pluginHost?: ScoutMcpInstallHost) {
  return Object.entries(record(servers)).filter(([key, value]) =>
    (key === "scout" || key === "scout-local") && usable(value, pluginHost)).length;
}

function providesLocalServer(root: string, host: ScoutMcpInstallHost) {
  return [".mcp.json", "mcp.json", "mcp_config.json", "plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]
    .some(file => {
      const data = optionalConfig(join(root, file));
      return localServers(data.mcpServers ?? data, host) > 0;
    });
}

export function inspectScoutPlugins(host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) {
  const home = env.HOME || homedir();
  const roots = new Set<string>();
  let legacy = false;
  if (host === "antigravity") {
    for (const dir of ["config", "antigravity-cli", "antigravity"]) {
      for (const name of ["scout", "scout-antigravity"]) {
        const root = join(home, ".gemini", dir, "plugins", name);
        if (!existsSync(root)) continue;
        roots.add(root);
        if (name === "scout-antigravity") legacy = true;
      }
    }
  } else if (host === "claude") {
    const base = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    const plugins = record(optionalConfig(join(base, "plugins/installed_plugins.json")).plugins);
    const enabled = record(optionalConfig(join(base, "settings.json")).enabledPlugins);
    for (const name of ["scout@openscout", "scout@openscout-dev"]) {
      const entries = plugins[name];
      if (enabled[name] === false || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry?.installPath === "string" && entry.installPath && (!entry.scope || entry.scope === "user")) roots.add(entry.installPath);
      }
    }
  } else if (host === "codex") {
    const base = env.CODEX_HOME || join(home, ".codex");
    const plugins = record(optionalConfig(join(base, "config.toml")).plugins);
    for (const [name, value] of Object.entries(plugins)) {
      if (!/^(scout|openscout)@[a-zA-Z0-9_-]+$/.test(name) || record(value).enabled !== true) continue;
      const [id, market] = name.split("@");
      const cache = join(base, "plugins/cache", market, id);
      try {
        const versions = readdirSync(cache).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
        const version = versions.find(v => existsSync(join(cache, v, ".mcp.json")) || existsSync(join(cache, v, ".codex-plugin/plugin.json")));
        if (version) roots.add(join(cache, version));
      } catch { /* Enabled but not downloaded. */ }
    }
  } else if (host === "cursor") {
    for (const name of ["scout", "cursor-scout", "openscout"]) {
      const root = join(home, ".cursor/plugins", name);
      if (existsSync(root)) roots.add(root);
    }
  }
  return {
    installed: roots.size > 0,
    providers: [...roots].filter(root => providesLocalServer(root, host)).length,
    legacy,
    advice: legacy ? "Remove the legacy scout-antigravity plugin and keep only the canonical scout plugin." : "",
  };
}

export function pluginMcpOutcome(host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) {
  const plugin = inspectScoutPlugins(host, env);
  if (!plugin.providers) return null;
  return { host, status: "already_provided_by_plugin" as const,
    detail: ("Scout MCP is already provided by the installed plugin. " + plugin.advice).trim() };
}

// Never run a harness CLI during setup preview: even list/get may initialize
// settings or open a credential store.
export function directScoutServers(host: ScoutMcpInstallHost, path: string, env: NodeJS.ProcessEnv) {
  const home = env.HOME || homedir();
  switch (host) {
    case "codex": return localServers(config(join(env.CODEX_HOME || join(home, ".codex"), "config.toml")).mcp_servers);
    case "claude": return localServers(config(env.CLAUDE_CONFIG_DIR
      ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json")).mcpServers);
    case "antigravity": return ["config", "antigravity-cli", "antigravity"].reduce((n, dir) =>
      n + localServers(config(join(home, ".gemini", dir, "mcp_config.json")).mcpServers), 0);
    case "zed": return Number(existsSync(path) && usable(readZedScoutContextServer(readFileSync(path, "utf8"))));
    case "hermes": return localServers(config(path).mcp_servers);
    case "opencode": return localServers(config(path).mcp);
    default: return localServers(config(path).mcpServers);
  }
}

#!/usr/bin/env bun
/**
 * Unified one-command deployment wrapper for Scout MCP Apps & ADE plugins.
 *
 * 1. Regenerates all 8 target packages from `plugins/shared/` via `generateAllPlugins()`.
 * 2. Syncs full plugin / skill directories for installed hosts on this machine:
 *    - Antigravity (`~/.gemini/config/plugins/scout`, retiring legacy `scout-antigravity`)
 *    - Claude Desktop, T3 Code, Cursor, OpenCode, Hermes skills & MCP configs
 *    - Codex & Claude Code via `scout mcp install`
 *
 * Usage:
 *   bun run deploy:plugins [--dry-run] [--force] [--no-build] [--profile <sel>] [--host <name>...]
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { BUNDLED_PLUGIN_SKILLS, generateAllPlugins } from "./build-plugins.ts";
import {
  installScoutMcpForHosts,
  parseMcpInstallCommandOptions,
  type ScoutMcpInstallHost,
} from "../packages/cli/src/cli/commands/mcp-install.ts";

export interface DeployAction {
  target: string;
  kind: "plugin-dir" | "skill-dir" | "mcp-config";
  status: "installed" | "already_installed" | "skipped" | "failed";
  detail: string;
}

function directoriesEqual(srcPath: string, destPath: string): boolean {
  let srcStat;
  let destStat;
  try {
    srcStat = lstatSync(srcPath);
    destStat = lstatSync(destPath);
  } catch {
    return false;
  }
  if (srcStat.isSymbolicLink() || destStat.isSymbolicLink()) {
    if (!srcStat.isSymbolicLink() || !destStat.isSymbolicLink()) return false;
    try {
      return readlinkSync(srcPath) === readlinkSync(destPath);
    } catch {
      return false;
    }
  }
  if (srcStat.isDirectory() !== destStat.isDirectory()) return false;
  if (srcStat.isFile() !== destStat.isFile()) return false;
  if (srcStat.isFile()) {
    if (srcStat.size !== destStat.size) return false;
    try {
      return readFileSync(srcPath).equals(readFileSync(destPath));
    } catch {
      return false;
    }
  }
  if (!srcStat.isDirectory()) return false;
  let srcEntries: string[];
  let destEntries: string[];
  try {
    srcEntries = readdirSync(srcPath).sort();
    destEntries = readdirSync(destPath).sort();
  } catch {
    return false;
  }
  if (srcEntries.length !== destEntries.length) return false;
  for (let i = 0; i < srcEntries.length; i += 1) {
    if (srcEntries[i] !== destEntries[i]) return false;
    if (!directoriesEqual(join(srcPath, srcEntries[i]!), join(destPath, destEntries[i]!))) {
      return false;
    }
  }
  return true;
}

export function syncDirectoryIfParentExists(input: {
  target: string;
  kind: "plugin-dir" | "skill-dir";
  src: string;
  dest: string;
  detectDir: string;
  dryRun: boolean;
  explicit: boolean;
  force?: boolean;
}): DeployAction {
  if (!input.explicit && !existsSync(input.detectDir)) {
    return {
      target: input.target,
      kind: input.kind,
      status: "skipped",
      detail: `Skipped ${input.target} ${input.kind}: ${input.detectDir} not found.`,
    };
  }
  let destIsSymlink = false;
  try {
    destIsSymlink = lstatSync(input.dest).isSymbolicLink();
  } catch {
    destIsSymlink = false;
  }
  if (destIsSymlink && existsSync(input.dest) && !input.force) {
    return {
      target: input.target,
      kind: input.kind,
      status: "already_installed",
      detail: `Preserved existing symlinked ${input.kind} at ${input.dest}`,
    };
  }
  if (!destIsSymlink && existsSync(input.dest) && directoriesEqual(input.src, input.dest)) {
    return {
      target: input.target,
      kind: input.kind,
      status: "already_installed",
      detail: `Already current at ${input.dest}`,
    };
  }
  if (input.dryRun) {
    return {
      target: input.target,
      kind: input.kind,
      status: "installed",
      detail: destIsSymlink
        ? `Would replace symlink ${input.dest} with ${input.src}`
        : `Would sync ${input.src} -> ${input.dest}`,
    };
  }
  const stagingDir = `${input.dest}.staging-${process.pid}-${Date.now()}`;
  const backupDir = `${input.dest}.backup-${process.pid}-${Date.now()}`;
  mkdirSync(dirname(input.dest), { recursive: true });
  rmSync(stagingDir, { recursive: true, force: true });
  try {
    cpSync(input.src, stagingDir, { recursive: true, force: true });
    if (destIsSymlink) {
      unlinkSync(input.dest);
      renameSync(stagingDir, input.dest);
    } else if (input.kind === "plugin-dir" && existsSync(input.dest)) {
      renameSync(input.dest, backupDir);
      try {
        renameSync(stagingDir, input.dest);
      } catch (swapError) {
        try {
          renameSync(backupDir, input.dest);
        } catch {
          // Best-effort rollback.
        }
        throw swapError;
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else if (existsSync(input.dest)) {
      cpSync(stagingDir, input.dest, { recursive: true, force: true });
      rmSync(stagingDir, { recursive: true, force: true });
    } else {
      renameSync(stagingDir, input.dest);
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
  return {
    target: input.target,
    kind: input.kind,
    status: "installed",
    detail: `Synced ${input.dest}`,
  };
}

export function deployPlugins(options: {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  hosts?: ScoutMcpInstallHost[];
  explicitHosts?: boolean;
  profile?: ReturnType<typeof parseMcpInstallCommandOptions>["profile"];
  dryRun?: boolean;
  force?: boolean;
  noBuild?: boolean;
}): DeployAction[] {
  const env = options.env ?? process.env;
  const home = env.HOME || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const explicit = Boolean(options.explicitHosts);

  if (!options.noBuild) {
    generateAllPlugins(options.repoRoot);
  }

  const actions: DeployAction[] = [];
  const wanted = new Set<ScoutMcpInstallHost>(options.hosts ?? []);
  const wants = (host: ScoutMcpInstallHost) => !explicit || wanted.size === 0 || wanted.has(host);

  // 1. Canonical Antigravity plugin directory sync (hooks, sidecar, rules, agents, skills, mcp_config)
  if (wants("antigravity")) {
    const agyPluginsDir = join(home, ".gemini", "config", "plugins");
    const agyAction = syncDirectoryIfParentExists({
      target: "antigravity",
      kind: "plugin-dir",
      src: join(options.repoRoot, "plugins", "antigravity"),
      dest: join(agyPluginsDir, "scout"),
      detectDir: join(home, ".gemini", "config"),
      dryRun,
      explicit,
      force,
    });
    if (explicit || agyAction.status !== "skipped") {
      actions.push(agyAction);
    }
    const legacyAgyDir = join(agyPluginsDir, "scout-antigravity");
    if (existsSync(legacyAgyDir)) {
      if (dryRun) {
        actions.push({
          target: "antigravity",
          kind: "plugin-dir",
          status: "installed",
          detail: `Would remove legacy duplicate plugin ${legacyAgyDir}`,
        });
      } else {
        rmSync(legacyAgyDir, { recursive: true, force: true });
        actions.push({
          target: "antigravity",
          kind: "plugin-dir",
          status: "installed",
          detail: `Removed legacy duplicate plugin ${legacyAgyDir}`,
        });
      }
    }
  }

  // 2. Bundled Scout skill sync for config-file ADEs (scout, scout-computer, scout-skills, scout-swarm, scout-listener, board, vercel-board)
  const skillTargets: Array<{ host: ScoutMcpInstallHost; detectDir: string; skillsRoot: string }> = [
    { host: "t3", detectDir: join(home, ".t3"), skillsRoot: join(home, ".t3", "skills") },
    { host: "cursor", detectDir: join(home, ".cursor"), skillsRoot: join(home, ".cursor", "skills") },
    { host: "opencode", detectDir: join(xdgConfig, "opencode"), skillsRoot: join(xdgConfig, "opencode", "skills") },
    { host: "hermes", detectDir: join(home, ".hermes"), skillsRoot: join(home, ".hermes", "skills") },
  ];
  for (const st of skillTargets) {
    if (!wants(st.host)) continue;
    for (const skill of BUNDLED_PLUGIN_SKILLS) {
      const skillAction = syncDirectoryIfParentExists({
        target: st.host,
        kind: "skill-dir",
        src: join(options.repoRoot, skill.relativeSourceDir),
        dest: join(st.skillsRoot, skill.id),
        detectDir: st.detectDir,
        dryRun,
        explicit,
        force,
      });
      if (explicit || skillAction.status !== "skipped") {
        actions.push(skillAction);
      }
      if (skillAction.status === "skipped") break;
    }
  }

  // 3. Register `scout mcp` across all non-Antigravity targets (Antigravity gets its MCP config via the plugin bundle)
  const mcpHosts = (options.hosts ?? []).filter((h) => h !== "antigravity");
  if (mcpHosts.length > 0) {
    const outcomes = installScoutMcpForHosts({
      env,
      hosts: mcpHosts,
      profile: options.profile,
      force,
      dryRun,
      run: (command, args) => {
        const res = spawnSync(command, args, { env, encoding: "utf8", stdio: "pipe" });
        return {
          status: res.status,
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
          error: res.error,
        };
      },
    });
    for (const outcome of outcomes) {
      actions.push({
        target: outcome.host,
        kind: "mcp-config",
        status: outcome.status,
        detail: outcome.detail,
      });
    }
  }

  return actions;
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log(
      [
        "Usage: bun run deploy:plugins [--host <antigravity|claude|claude-desktop|t3|cursor|codex|opencode|hermes|zed>...] [--profile <sel>] [--force] [--dry-run] [--no-build]",
        "",
        "Rebuilds all generated Scout ADE plugin packages from plugins/shared/ and deploys",
        "plugins, skills, and MCP server entries to every detected host on this machine.",
      ].join("\n"),
    );
    process.exit(0);
  }

  const { values } = parseArgs({
    args: rawArgs,
    options: {
      host: { type: "string", multiple: true },
      profile: { type: "string" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-build": { type: "boolean" },
    },
  });

  const forwardedArgs: string[] = [];
  for (const h of values.host ?? []) forwardedArgs.push("--host", h);
  if (values.profile) forwardedArgs.push("--profile", values.profile);
  if (values.force) forwardedArgs.push("--force");
  if (values["dry-run"]) forwardedArgs.push("--dry-run");

  const parsed = parseMcpInstallCommandOptions(forwardedArgs, process.env);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const actions = deployPlugins({
    repoRoot,
    env: process.env,
    hosts: parsed.hosts,
    explicitHosts: Boolean(values.host?.length),
    profile: parsed.profile,
    dryRun: parsed.dryRun,
    force: parsed.force,
    noBuild: Boolean(values["no-build"]),
  });

  for (const a of actions) {
    console.log(`[${a.target}:${a.kind}] (${a.status}) ${a.detail}`);
  }
}

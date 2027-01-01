import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { preflightLifecycle } from "../../../bin/lifecycle-preflight.mjs";
import {
  buildSetupHostHints,
  detectHostPluginState,
  normalizeSetupHost,
  parseHostSetupOptions,
  renderHostSetupHelp,
  renderHostSetupReport,
  runHostSetup,
} from "./host-setup.ts";

describe("scout setup <host>", () => {
  test("normalizes host aliases and lets setup subcommands through preflightLifecycle", () => {
    expect(normalizeSetupHost("claude")).toBe("claude");
    expect(normalizeSetupHost("claude-code")).toBe("claude");
    expect(normalizeSetupHost("agy")).toBe("antigravity");
    expect(normalizeSetupHost("t3-code")).toBe("t3");
    expect(normalizeSetupHost("opencode")).toBe("opencode");
    expect(normalizeSetupHost("muse")).toBe("muse");
    expect(normalizeSetupHost("openclaw")).toBe("openclaw");
    expect(normalizeSetupHost("unknown")).toBeNull();

    for (const argv of [
      ["setup", "claude"],
      ["setup", "claude", "--plugin", "--json"],
      ["setup", "claude", "--help"],
      ["setup", "muse", "--json"],
      ["setup", "openclaw", "--json"],
      ["setup", "agents-md", "--dry-run"],
      ["setup", "permissions"],
      ["setup", "--no-mcp"],
    ]) {
      expect(preflightLifecycle(argv), argv.join(" ")).toBeNull();
    }
  });

  test("parses host setup flags and rejects unknown flags", () => {
    expect(parseHostSetupOptions("claude", ["--plugin", "--shared", "--no-hooks", "--force", "--dry-run", "--json"])).toEqual({
      host: "claude",
      plugin: true,
      shared: true,
      noHooks: true,
      force: true,
      dryRun: true,
      help: false,
    });
    expect(() => parseHostSetupOptions("claude", ["--bogus"])).toThrow("unexpected argument for setup claude");
  });

  test("detects Claude plugin installation vs legacy openscout-dev install", () => {
    const home = mkdtempSync(join(tmpdir(), "scout-host-setup-plugin-"));
    try {
      expect(detectHostPluginState("claude", home)).toMatchObject({ installed: false, staleDevInstall: false });

      const pluginsDir = join(home, ".claude", "plugins");
      mkdirSync(pluginsDir, { recursive: true });
      writeFileSync(join(pluginsDir, "installed_plugins.json"), JSON.stringify({
        version: 2,
        plugins: {
          "scout@openscout-dev": [{ version: "0.2.0" }],
        },
      }));
      expect(detectHostPluginState("claude", home)).toMatchObject({
        installed: false,
        version: "0.2.0",
        staleDevInstall: true,
      });

      writeFileSync(join(pluginsDir, "installed_plugins.json"), JSON.stringify({
        version: 2,
        plugins: {
          "scout@openscout": [{ version: "0.7.5" }],
        },
      }));
      expect(detectHostPluginState("claude", home)).toMatchObject({
        installed: true,
        version: "0.7.5",
        staleDevInstall: false,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("wires Claude skills, MCP, statusline, hooks, and surfaces plugin install commands in one shot", async () => {
    const home = mkdtempSync(join(tmpdir(), "scout-host-setup-claude-"));
    try {
      const skillCalls: Array<{ targetIds?: readonly string[]; dryRun?: boolean }> = [];
      const mcpCalls: Array<{ host: string; force: boolean; dryRun: boolean; shared: boolean }> = [];
      const hookCalls: Array<{ harness: string; dryRun: boolean }> = [];
      const report = await runHostSetup(
        parseHostSetupOptions("claude", []),
        undefined,
        {
          homeDirectory: home,
          installSkills: async (opts) => {
            skillCalls.push(opts);
            return {
              source: "/bundled/scout/SKILL.md",
              entries: [
                { id: "claude", skillId: "scout", harness: "claude", target: join(home, ".claude/skills/scout/SKILL.md"), status: "installed" },
                { id: "claude", skillId: "scout-computer", harness: "claude", target: join(home, ".claude/skills/scout-computer/SKILL.md"), status: "installed" },
                { id: "claude", skillId: "scout-skills", harness: "claude", target: join(home, ".claude/skills/scout-skills/SKILL.md"), status: "installed" },
                { id: "claude", skillId: "scout-swarm", harness: "claude", target: join(home, ".claude/skills/scout-swarm/SKILL.md"), status: "installed" },
              ],
            };
          },
          installMcp: async (input) => {
            mcpCalls.push({ host: input.host, force: input.force, dryRun: input.dryRun, shared: input.shared });
            return { host: "claude", status: "installed", detail: "Installed scout MCP for Claude Code." };
          },
          installStatusline: async () => ({
            status: "installed",
            settingsPath: join(home, ".claude/settings.json"),
            wrapperPath: join(home, ".openscout/claude-statusline.sh"),
            delegatePath: "",
            command: "sh",
          }),
          applyHooks: async (input) => {
            hookCalls.push(input);
            return { status: "applied", detail: "Applied claude hooks via local runtime." };
          },
        },
      );

      expect(skillCalls).toEqual([{ targetIds: ["claude"], dryRun: false }]);
      expect(mcpCalls).toEqual([{ host: "claude", force: false, dryRun: false, shared: false }]);
      expect(hookCalls).toEqual([{ harness: "claude", dryRun: false }]);
      expect(report.ready).toBe(true);
      expect(report.agentGuideUrl).toBe("https://openscout.app/claude/agents.md");
      expect(report.plugin).toMatchObject({
        status: "available",
        pluginName: "scout@openscout",
        repositoryUrl: "https://github.com/openscout-app/claude-scout",
        applyCommand: "scout setup claude --plugin",
        installCommands: ["claude plugin install --marketplace openscout-app/claude-scout scout"],
      });
      expect(report.nextSteps).toContain("Install Claude Code plugin (slash commands / channel): scout setup claude --plugin");

      const rendered = renderHostSetupReport(report);
      expect(rendered).toContain("scout, scout-computer, scout-skills, scout-swarm");
      expect(renderHostSetupHelp("claude")).toContain("scout, scout-computer, scout-skills, scout-swarm");
      expect(rendered).toContain("Installed scout MCP for Claude Code.");
      expect(rendered).toContain("scout setup claude --plugin");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("runs native host plugin installer when --plugin is passed and supports --dry-run", async () => {
    const home = mkdtempSync(join(tmpdir(), "scout-host-setup-plugin-run-"));
    try {
      const executed: Array<{ command: string; args: readonly string[] }> = [];
      const dryReport = await runHostSetup(
        parseHostSetupOptions("claude", ["--plugin", "--dry-run"]),
        undefined,
        {
          homeDirectory: home,
          installSkills: async () => ({ source: "/bundled/scout/SKILL.md", entries: [] }),
          installMcp: async () => ({ host: "claude", status: "installed", detail: "Would install scout MCP." }),
          applyHooks: async () => ({ status: "applied", detail: "Would apply claude hooks." }),
          resolveExecutable: () => "/usr/local/bin/claude",
          runCommand: async (command, args) => {
            executed.push({ command, args });
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );
      expect(executed).toEqual([]);
      expect(dryReport.plugin.status).toBe("installed");
      expect(dryReport.plugin.detail).toContain("Would run: claude plugin install --marketplace openscout-app/claude-scout scout");

      const liveReport = await runHostSetup(
        parseHostSetupOptions("claude", ["--plugin", "--no-hooks"]),
        undefined,
        {
          homeDirectory: home,
          installSkills: async () => ({ source: "/bundled/scout/SKILL.md", entries: [] }),
          installMcp: async () => ({ host: "claude", status: "already_installed", detail: "Already installed." }),
          installStatusline: async () => ({
            status: "installed",
            settingsPath: join(home, ".claude/settings.json"),
            wrapperPath: join(home, ".openscout/claude-statusline.sh"),
            delegatePath: "",
            command: "sh",
          }),
          resolveExecutable: () => "/usr/local/bin/claude",
          runCommand: async (command, args) => {
            executed.push({ command, args });
            return { exitCode: 0, stdout: "ok", stderr: "" };
          },
        },
      );
      expect(executed).toEqual([
        { command: "/usr/local/bin/claude", args: ["plugin", "install", "--marketplace", "openscout-app/claude-scout", "scout"] },
      ]);
      expect(liveReport.hooks?.status).toBe("skipped");
      expect(liveReport.plugin.status).toBe("installed");
      expect(liveReport.ready).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("buildSetupHostHints lists only detected hosts with setup, plugin, and guide metadata", () => {
    const hints = buildSetupHostHints([
      { host: "claude", status: "installed", detail: "Installed." },
      { host: "codex", status: "already_installed", detail: "Already installed." },
      { host: "zed", status: "skipped", detail: "Zed not found." },
    ]);
    expect(hints).toEqual([
      {
        host: "claude",
        label: "Claude Code",
        setupCommand: "scout setup claude",
        pluginCommand: "scout setup claude --plugin",
        agentGuideUrl: "https://openscout.app/claude/agents.md",
      },
      {
        host: "codex",
        label: "Codex",
        setupCommand: "scout setup codex",
        pluginCommand: "scout setup codex --plugin",
        agentGuideUrl: "https://openscout.app/codex/agents.md",
      },
    ]);
  });

  test("returns external personal-assistant pairing guidance for muse and openclaw", async () => {
    const museReport = await runHostSetup(parseHostSetupOptions("muse", []));
    expect(museReport.ready).toBe(true);
    expect(museReport.mcp).toBeNull();
    expect(museReport.skills.status).toBe("skipped");
    expect(museReport.agentGuideUrl).toBe("https://openscout.app/muse/agents.md");
    expect(museReport.nextSteps.some((step) => step.includes("scout-tailscale"))).toBe(true);
    expect(museReport.nextSteps.some((step) => step.includes("scout mesh guests list"))).toBe(true);
    expect(museReport.nextSteps.some((step) => step.includes("openscout.app/remote/install.sh"))).toBe(true);

    const openclawReport = await runHostSetup(parseHostSetupOptions("openclaw", []));
    expect(openclawReport.ready).toBe(true);
    expect(openclawReport.mcp).toBeNull();
    expect(openclawReport.agentGuideUrl).toBe("https://openscout.app/openclaw/agents.md");
    expect(openclawReport.nextSteps.some((step) => step.includes("scout mesh guests list"))).toBe(true);
  });

  test("scout setup codex idempotently populates ~/.codex/AGENTS.md and respects --dry-run", async () => {
    const home = mkdtempSync(join(tmpdir(), "scout-host-setup-codex-"));
    try {
      const stubDeps = {
        homeDirectory: home,
        installSkills: async () => ({ source: "/bundled/scout/SKILL.md", entries: [] }),
        installMcp: async () => ({ host: "codex" as const, status: "installed" as const, detail: "Installed scout MCP for Codex." }),
      };

      const dryReport = await runHostSetup(parseHostSetupOptions("codex", ["--dry-run"]), undefined, stubDeps);
      expect(dryReport.agentsMd?.change).toBe("added");
      expect(existsSync(join(home, ".codex", "AGENTS.md"))).toBe(false);
      expect(renderHostSetupReport(dryReport)).toContain("AGENTS.md:  would be added");

      const report = await runHostSetup(parseHostSetupOptions("codex", []), undefined, stubDeps);
      expect(report.ready).toBe(true);
      expect(report.agentsMd?.change).toBe("added");
      const agentsText = readFileSync(join(home, ".codex", "AGENTS.md"), "utf8");
      expect(agentsText).toContain("<!-- scout:begin -->");
      expect(agentsText).toContain("scout/SKILL.md");
      expect(agentsText).toContain("scout wait <id> --timeout 1800");
      expect(renderHostSetupReport(report)).toContain("AGENTS.md:  added");

      const second = await runHostSetup(parseHostSetupOptions("codex", []), undefined, stubDeps);
      expect(second.agentsMd?.change).toBe("unchanged");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

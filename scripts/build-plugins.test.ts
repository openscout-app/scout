import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ANTIGRAVITY_PLUGIN_SKILLS, BUNDLED_PLUGIN_SKILLS, copyTree, generateAllPlugins, pruneUnlistedEntries } from "./build-plugins.ts";
import { deployPlugins, syncDirectoryIfParentExists } from "./deploy-plugins.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

test("the directory package builds one local server with the three native views", () => {
  const root = mkdtempSync(join(tmpdir(), "scout-directory-"));
  try {
    const out = join(root, "scout");
    const build = Bun.spawnSync([process.execPath, join(REPO_ROOT, "scripts/build-directory-plugin.ts"), out], {
      cwd: root, env: { ...process.env, HOME: root, NODE_PATH: "" },
    });
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const probe = Bun.spawnSync([process.execPath, "--no-install", join(out, "server/index.js")], {
      cwd: out, env: { HOME: root, PATH: process.env.PATH, OPENSCOUT_BROKER_URL: "http://127.0.0.1:1" },
      stdin: Buffer.from(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }) + "\n"),
      timeout: 5000,
    });
    // A bundled CLI entry point must never write help text into the MCP transport.
    expect(probe.exitCode, probe.stdout.toString().slice(0, 200)).toBe(0);
    expect(JSON.parse(probe.stdout.toString())).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: {} } });
    const onboarding = readFileSync(join(out, "skills/get-started/SKILL.md"), "utf8");
    expect(onboarding).toContain("Keep the summary in this thread");
    expect(onboarding).not.toContain("feedback_send");
    const config = JSON.parse(readFileSync(join(out, "mcp.json"), "utf8"));
    expect(Object.keys(config.mcpServers)).toEqual(["scout"]);
    expect(config.mcpServers.scout).toMatchObject({
      type: "stdio", command: "bun", args: ["--no-install", "${PLUGIN_ROOT}/server/index.js"],
    });
    const plugin = JSON.parse(readFileSync(join(out, "plugin.json"), "utf8"));
    const extension = plugin.extensions["com.openai"];
    expect(extension.interface.logo).toBe("./assets/logo.svg");
    expect(extension.interface.composerIcon).toBe(extension.interface.logo);
    expect(extension.review.test_cases.positive.map((item: { tools_triggered: string }) => item.tools_triggered))
      .toEqual(["show", "session_radar", "session_peek", "board_read", "task_claim"]);
    expect(extension.review.test_cases.negative).toHaveLength(3);
    for (const file of ["plugin.json", "assets/logo.svg", "skills/get-started/SKILL.md", "server/index.js",
      ...["board", "radar", "show-preview"].map(name => `server/mcp-apps/${name}.html`)]) {
      expect(existsSync(join(out, file)), file).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("build-plugins multi-ADE generator", () => {
  test("generates all 8 core ADE targets and manifest.index.json from plugins/shared", () => {
    const result = generateAllPlugins(REPO_ROOT);
    expect(result.targets).toEqual([
      "antigravity",
      "claude-code",
      "claude-desktop",
      "t3-code",
      "cursor",
      "codex",
      "opencode",
      "hermes",
    ]);

    const shared = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/shared/manifest.json"), "utf8"));

    // Antigravity (single canonical `scout` plugin bundling `scout` MCP + hosted chat + hooks + sidecar + agents + skills)
    const agyPlugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/antigravity/plugin.json"), "utf8"));
    expect(agyPlugin.name).toBe("scout");
    expect(agyPlugin.displayName).toBe("Scout");
    const agyMcp = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/antigravity/mcp_config.json"), "utf8"));
    expect(agyMcp.mcpServers.scout).toEqual({
      command: "scout",
      args: ["mcp"],
      env: {
        OPENSCOUT_HARNESS: "antigravity",
        OPENSCOUT_MCP_PROFILE: shared.profiles.ui,
      },
    });
    expect(agyMcp.mcpServers["scout-local"]).toBeUndefined();
    expect(agyMcp.mcpServers["scout-chat-hosted"].url).toBe(shared.hostedChatUrl);
    const agyRules = readFileSync(join(REPO_ROOT, "plugins/antigravity/rules/AGENTS.md"), "utf8");
    expect(agyRules).toContain("single canonical Scout plugin");
    expect(agyRules).toContain("`scout` MCP");
    expect(agyRules).not.toContain("scout-local");
    expect(agyRules).toContain("/swarm");
    expect(agyRules).toContain("swarm-liaison");
    expect(existsSync(join(REPO_ROOT, "plugins/antigravity/agents/scout-liaison.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/antigravity/scripts/run-scout-mcp.sh"))).toBe(true);
    const agySidecarManifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "plugins/antigravity/sidecars/scout-events/sidecar.json"), "utf8"),
    );
    expect(agySidecarManifest).toMatchObject({
      display_name: "Scout Events",
      command: "node",
      args: ["main.mjs"],
      restart_policy: "always",
    });
    expect(existsSync(join(REPO_ROOT, "plugins/antigravity/sidecars/scout-events/main.mjs"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/antigravity/sidecars/scout-events/bridge.mjs"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/antigravity/sidecars/scout-events/bridge.test.ts"))).toBe(false);

    // Claude Code
    const claudePlugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/claude-code/.claude-plugin/plugin.json"), "utf8"));
    expect(claudePlugin.version).toBe(shared.version);
    expect(existsSync(join(REPO_ROOT, "plugins/claude-code/.mcp.json"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/claude-code/hooks/hooks.json"))).toBe(true);

    // Claude Desktop (.mcpb v0.3 + claude_desktop_config.json)
    const desktopManifest = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/claude-desktop/manifest.json"), "utf8"));
    expect(desktopManifest.manifest_version).toBe("0.3");
    expect(desktopManifest.server.mcp_config.env.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.ui);
    const desktopConfig = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/claude-desktop/claude_desktop_config.json"), "utf8"));
    expect(desktopConfig.mcpServers["scout-local"].command).toBe("scout");

    // T3 Code
    const t3Settings = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/t3-code/settings.json"), "utf8"));
    expect(t3Settings.mcpServers["scout-local"].env.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.ui);
    expect(t3Settings.mcpServers["scout-chat-hosted"].url).toBe(shared.hostedChatUrl);
    expect(existsSync(join(REPO_ROOT, "plugins/t3-code/AGENTS.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/t3-code/skills/scout-listener/SKILL.md"))).toBe(true);

    // Cursor
    const cursorMcp = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/cursor/mcp.json"), "utf8"));
    expect(cursorMcp.mcpServers["scout-local"].command).toBe("scout");
    expect(cursorMcp.mcpServers["scout-local"].env.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.ui);
    expect(existsSync(join(REPO_ROOT, "plugins/cursor/.cursor/rules/scout.mdc"))).toBe(true);

    // Codex
    const codexToml = readFileSync(join(REPO_ROOT, "plugins/codex/config.toml"), "utf8");
    expect(codexToml).toContain(`OPENSCOUT_MCP_PROFILE = "${shared.profiles.codex}"`);
    expect(codexToml).not.toContain(",apps");
    const codexPlugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/codex/.codex-plugin/plugin.json"), "utf8"));
    expect(codexPlugin).toMatchObject({ skills: "./skills/", mcpServers: "./.mcp.json" });
    expect(codexPlugin.interface.defaultPrompt).toEqual(shared.codex.defaultPrompt);
    expect(codexPlugin.interface).toMatchObject({ composerIcon: "./assets/logo.svg", logo: "./assets/logo.svg" });
    expect(existsSync(join(REPO_ROOT, "plugins/codex/assets/logo.svg"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/codex/skills/board/SKILL.md"))).toBe(true);
    const codexMcp = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/codex/.mcp.json"), "utf8"));
    expect(codexMcp.mcpServers["scout-local"].env.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.codex);
    // `/board` is Scout's board in every target; the Vercel Board viewer group stays out of the defaults.
    for (const profile of Object.values(shared.profiles) as string[]) {
      expect(profile.split(",")).toContain("tasks");
      expect(profile.split(",")).not.toContain("board");
    }
    const codexBoardSkill = readFileSync(join(REPO_ROOT, "plugins/codex/skills/board/SKILL.md"), "utf8");
    expect(codexBoardSkill).toContain("board_read");
    expect(codexBoardSkill).not.toContain("vb_task_");
    const marketplace = JSON.parse(readFileSync(join(REPO_ROOT, ".agents/plugins/marketplace.json"), "utf8"));
    expect(marketplace.plugins[0].source).toEqual({ source: "local", path: "./plugins/codex" });

    // OpenCode
    const opencodeJson = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/opencode/opencode.json"), "utf8"));
    expect(opencodeJson.mcp["scout-local"].type).toBe("local");
    expect(opencodeJson.mcp["scout-local"].command).toEqual(["scout", "mcp"]);
    expect(opencodeJson.mcp["scout-local"].environment.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.cli);
    expect(opencodeJson.mcp["scout-chat-hosted"].type).toBe("remote");
    expect(existsSync(join(REPO_ROOT, "plugins/opencode/.opencode/skills/scout-listener/SKILL.md"))).toBe(true);

    // Hermes
    const hermesYaml = readFileSync(join(REPO_ROOT, "plugins/hermes/config.yaml"), "utf8");
    expect(hermesYaml).toContain("mcp_servers:");
    expect(hermesYaml).toContain(`OPENSCOUT_MCP_PROFILE: "${shared.profiles.cli}"`);
    expect(existsSync(join(REPO_ROOT, "plugins/hermes/skills/scout-listener/SKILL.md"))).toBe(true);

    // Canonical Antigravity plugin bundles the full shared Scout skill suite plus /show and swarm-liaison
    const expectedSkills = BUNDLED_PLUGIN_SKILLS.map((skill) => skill.id);
    expect(expectedSkills).toEqual(["scout", "scout-computer", "scout-skills", "scout-swarm", "scout-listener", "board", "radar", "brief", "vercel-board"]);
    const agySkillIds = ANTIGRAVITY_PLUGIN_SKILLS.map((skill) => skill.id);
    expect(agySkillIds).toEqual([...expectedSkills, "show", "swarm-liaison"]);
    for (const skillId of agySkillIds) {
      expect(existsSync(join(REPO_ROOT, "plugins/antigravity/skills", skillId, "SKILL.md")), skillId).toBe(true);
    }

    // Other targets bundle the full canonical Scout skill suite
    const targetSkillRoots = [
      join(REPO_ROOT, "plugins/claude-code/skills"),
      join(REPO_ROOT, "plugins/claude-desktop/skills"),
      join(REPO_ROOT, "plugins/t3-code/skills"),
      join(REPO_ROOT, "plugins/cursor/skills"),
      join(REPO_ROOT, "plugins/codex/skills"),
      join(REPO_ROOT, "plugins/opencode/.opencode/skills"),
      join(REPO_ROOT, "plugins/hermes/skills"),
    ];
    for (const root of targetSkillRoots) {
      expect(existsSync(join(root, "swarm-liaison"))).toBe(false);
      for (const skillId of expectedSkills) {
        const guide = readFileSync(join(root, skillId, "SKILL.md"), "utf8");
        expect(guide, `${root}/${skillId}`).toContain("automatically report each verified Scout");
        expect(guide).toContain("operator");
        expect(guide).toContain("--note-only");
        expect(guide).toContain("attachments");
      }
    }

    for (const target of ["claude-code", "antigravity"]) {
      const listener = readFileSync(join(REPO_ROOT, "plugins", target, "agents/scout-listener.md"), "utf8");
      expect(listener).toContain("Only the coordinator handles Scout feedback");
    }

    // Index
    const index = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/manifest.index.json"), "utf8"));
    expect(index.targets).toHaveLength(8);
    expect(index.bundledSkills).toEqual(expectedSkills);
  });

  test("deployPlugins syncs plugins, skills, and MCP configs cleanly into an isolated HOME", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "scout-deploy-home-"));
    const fakeBin = join(fakeHome, "scout-bin");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Seed existing host dirs (including legacy scout-antigravity duplicate and stale skill under scout to verify cleanup)
    mkdirSync(join(fakeHome, ".gemini", "config", "plugins", "scout-antigravity"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "config", "plugins", "scout-antigravity", "plugin.json"), "{\"name\":\"scout-antigravity\"}\n", "utf8");
    mkdirSync(join(fakeHome, ".gemini", "config", "plugins", "scout", "skills", "retired-stale-skill"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "config", "plugins", "scout", "skills", "retired-stale-skill", "SKILL.md"), "# stale\n", "utf8");
    mkdirSync(join(fakeHome, ".t3", "userdata"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".t3", "userdata", "settings.json"),
      JSON.stringify({ providerInstances: { claudeAgent: { enabled: true } } }, null, 2),
      "utf8",
    );
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
    mkdirSync(join(fakeHome, ".hermes"), { recursive: true });
    writeFileSync(join(fakeHome, ".hermes", "config.yaml"), "# User comment\nmodel: claude-opus\n", "utf8");

    try {
      const actions = deployPlugins({
        repoRoot: REPO_ROOT,
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_CONFIG_HOME: join(fakeHome, ".config"),
          OPENSCOUT_CLI_BIN: fakeBin,
        },
        hosts: ["antigravity", "t3", "opencode", "hermes"],
        explicitHosts: true,
        noBuild: true,
        dryRun: false,
      });

      expect(actions.every((a) => a.status === "installed")).toBe(true);
      const agy = join(fakeHome, ".gemini", "config", "plugins", "scout");
      expect(existsSync(join(fakeHome, ".gemini", "config", "plugins", "scout-antigravity"))).toBe(false);
      expect(existsSync(join(agy, "plugin.json"))).toBe(true);
      expect(existsSync(join(agy, "mcp_config.json"))).toBe(true);
      expect(existsSync(join(agy, "skills/scout/SKILL.md"))).toBe(true);
      expect(existsSync(join(agy, "skills/board/SKILL.md"))).toBe(true);
      expect(existsSync(join(agy, "skills/scout-computer/SKILL.md"))).toBe(true);
      expect(existsSync(join(agy, "skills/show/SKILL.md"))).toBe(true);
      expect(existsSync(join(agy, "skills/scout-listener/SKILL.md"))).toBe(true);
      expect(existsSync(join(agy, "skills/retired-stale-skill"))).toBe(false);
      const liaison = readFileSync(join(agy, "skills/swarm-liaison/SKILL.md"), "utf8");
      expect(liaison).toContain("name: swarm-liaison");
      expect(liaison).toContain("scout ask --continue <last-ref> --prompt-file <abs-path>");
      expect(liaison).toContain("scout wait <flightId> --timeout 600");
      expect(liaison).toContain("mentions_only: true");
      for (const skillId of ["scout", "scout-computer", "scout-skills", "scout-swarm", "scout-listener"]) {
        expect(existsSync(join(fakeHome, ".t3", "skills", skillId, "SKILL.md"))).toBe(true);
        expect(existsSync(join(fakeHome, ".config", "opencode", "skills", skillId, "SKILL.md"))).toBe(true);
        expect(existsSync(join(fakeHome, ".hermes", "skills", skillId, "SKILL.md"))).toBe(true);
      }

      const t3Saved = JSON.parse(readFileSync(join(fakeHome, ".t3", "userdata", "settings.json"), "utf8"));
      expect(t3Saved.providerInstances.claudeAgent.enabled).toBe(true);
      expect(t3Saved.mcpServers.scout.command).toBe(fakeBin);
      expect(t3Saved.mcpServers.scout.env.OPENSCOUT_MCP_PROFILE).toContain(",apps");

      const ocSaved = JSON.parse(readFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), "utf8"));
      expect(ocSaved.mcp.scout.type).toBe("local");
      expect(ocSaved.mcp.scout.command).toEqual([fakeBin, "mcp"]);

      const hermesSaved = readFileSync(join(fakeHome, ".hermes", "config.yaml"), "utf8");
      expect(hermesSaved).toContain("# User comment");
      expect(hermesSaved).toContain("model: claude-opus");
      expect(hermesSaved).toContain("mcp_servers:");
      expect(hermesSaved).toContain(`command: "${fakeBin}"`);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("syncDirectoryIfParentExists preserves valid skill symlinks unless forced", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "scout-symlink-skill-"));
    const srcDir = join(tempRoot, "src-skill");
    const targetDir = join(tempRoot, "linked-target");
    const skillsRoot = join(tempRoot, "cursor", "skills");
    const destLink = join(skillsRoot, "scout");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(skillsRoot, { recursive: true });
    writeFileSync(join(srcDir, "SKILL.md"), "# fresh\n", "utf8");
    writeFileSync(join(targetDir, "SKILL.md"), "# linked\n", "utf8");
    symlinkSync(targetDir, destLink);

    try {
      const preserved = syncDirectoryIfParentExists({
        target: "cursor",
        kind: "skill-dir",
        src: srcDir,
        dest: destLink,
        detectDir: join(tempRoot, "cursor"),
        dryRun: false,
        explicit: true,
      });
      expect(preserved.status).toBe("already_installed");
      expect(lstatSync(destLink).isSymbolicLink()).toBe(true);

      const replaced = syncDirectoryIfParentExists({
        target: "cursor",
        kind: "skill-dir",
        src: srcDir,
        dest: destLink,
        detectDir: join(tempRoot, "cursor"),
        dryRun: false,
        explicit: true,
        force: true,
      });
      expect(replaced.status).toBe("installed");
      expect(lstatSync(destLink).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(destLink, "SKILL.md"), "utf8")).toBe("# fresh\n");

      // build-plugins copyTree/pruneUnlistedEntries unlink destination symlinks without deleting files inside symlink targets.
      writeFileSync(join(targetDir, "EXTRA.md"), "keep me\n", "utf8");
      const buildLink = join(tempRoot, "generated-skill");
      symlinkSync(targetDir, buildLink);
      pruneUnlistedEntries(buildLink, new Set(["SKILL.md"]));
      expect(existsSync(join(targetDir, "EXTRA.md"))).toBe(true);
      symlinkSync(targetDir, buildLink);
      copyTree(srcDir, buildLink);
      expect(lstatSync(buildLink).isSymbolicLink()).toBe(false);
      expect(existsSync(join(targetDir, "EXTRA.md"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("shared scout-lifecycle.mjs supports both Antigravity and Claude Code hook payloads", async () => {
    const hookScript = join(REPO_ROOT, "plugins/claude-code/hooks/scout-lifecycle.mjs");
    const tempDir = mkdtempSync(join(tmpdir(), "scout-claude-hook-"));
    const snapshotFile = join(tempDir, "snapshot.json");
    writeFileSync(
      snapshotFile,
      JSON.stringify({
        flights: {
          "flt-claude-1": {
            id: "flt-claude-1",
            state: "running",
            targetAgentId: "dev.air-local",
            metadata: { claudeSessionId: "sess-claude-9" },
          },
        },
      }),
      "utf8",
    );

    async function runHook(payload: Record<string, unknown>) {
      const proc = Bun.spawn(["node", hookScript], {
        env: { ...process.env, OPENSCOUT_HOOK_SNAPSHOT_FILE: snapshotFile },
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return JSON.parse(out);
    }

    try {
      const startOut = await runHook({ hook_event_name: "SessionStart", session_id: "sess-claude-9" });
      expect(startOut.hookSpecificOutput?.additionalContext).toContain("flt-claude-1");

      const stopOut = await runHook({ hook_event_name: "Stop", session_id: "sess-claude-9", stop_hook_active: false });
      expect(stopOut.decision).toBe("block");
      expect(stopOut.reason).toContain("flt-claude-1");

      const stopLoop = await runHook({ hook_event_name: "Stop", session_id: "sess-claude-9", stop_hook_active: true });
      expect(stopLoop).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

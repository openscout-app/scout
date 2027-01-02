import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readManagedInstalls } from "./managed-installs.js";
import { resolveClaudeStatuslineDelegatePath } from "./claude-statusline.js";
import { readLegacyAppsSettings } from "./host-inventory/legacy-apps-settings.js";
import { loadOrCreateStableNodeQualifier } from "./node-identity.js";
import {
  buildRelayAgentInstance,
  clearGitBranchCache,
  initializeOpenScoutSetup,
  installClaudeStatuslineTool,
  installScoutSkillToHarnesses,
  readOpenScoutSettings,
  resolveOpenScoutSetupContextRoot,
  writeOpenScoutSettings,
} from "./setup.js";
import { encodeClaudeProjectsSlug } from "./user-project-hints.js";

const originalClaudeTransport = process.env.OPENSCOUT_CLAUDE_TRANSPORT;
const originalHome = process.env.HOME;
const originalSupportDirectory = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;
const originalRelayHub = process.env.OPENSCOUT_RELAY_HUB;
const originalSetupCwd = process.env.OPENSCOUT_SETUP_CWD;
const originalSkipUserProjectHints = process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;
const telegramEnvKeys = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET_TOKEN", "TELEGRAM_API_BASE_URL", "TELEGRAM_BOT_USERNAME"] as const;
const originalTelegramEnv = Object.fromEntries(telegramEnvKeys.map((key) => [key, process.env[key]]));
const testDirectories = new Set<string>();

// A token the fixture did not write may be a real credential from outside the
// test folder, so a failed assertion shows only its length.
function redactUnexpectedToken(value: string, expected: string): string {
  return value === expected ? value : `<unexpected ${value.length}-character value>`;
}

afterEach(() => {
  if (originalClaudeTransport === undefined) {
    delete process.env.OPENSCOUT_CLAUDE_TRANSPORT;
  } else {
    process.env.OPENSCOUT_CLAUDE_TRANSPORT = originalClaudeTransport;
  }
  for (const key of telegramEnvKeys) {
    const original = originalTelegramEnv[key];
    if (original === undefined) delete process.env[key]; else process.env[key] = original;
  }
  process.env.HOME = originalHome;
  if (originalSupportDirectory === undefined) {
    delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  } else {
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = originalSupportDirectory;
  }
  if (originalControlHome === undefined) {
    delete process.env.OPENSCOUT_CONTROL_HOME;
  } else {
    process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  }
  if (originalRelayHub === undefined) {
    delete process.env.OPENSCOUT_RELAY_HUB;
  } else {
    process.env.OPENSCOUT_RELAY_HUB = originalRelayHub;
  }
  if (originalSetupCwd === undefined) {
    delete process.env.OPENSCOUT_SETUP_CWD;
  } else {
    process.env.OPENSCOUT_SETUP_CWD = originalSetupCwd;
  }
  if (originalSkipUserProjectHints === undefined) {
    delete process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;
  } else {
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = originalSkipUserProjectHints;
  }

  for (const directory of testDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  testDirectories.clear();
});

describe("setup inventory", () => {
  for (const savedProfile of [false, true]) {
    test(`saved-only discovery excludes inferred roots with ${savedProfile ? "unrelated saved profile" : "missing settings"}`, async () => {
      const home = join(tmpdir(), `openscout-saved-roots-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      testDirectories.add(home);
      const scanRoot = join(home, "dev");
      const projectRoot = join(scanRoot, "project");
      const support = join(home, "support");
      mkdirSync(projectRoot, { recursive: true });
      mkdirSync(support, { recursive: true });
      writeFileSync(join(projectRoot, "package.json"), '{"name":"saved-roots-fixture"}\n');
      process.env.HOME = home;
      process.env.OPENSCOUT_SUPPORT_DIRECTORY = support;
      process.env.OPENSCOUT_CONTROL_HOME = join(home, "control");
      process.env.OPENSCOUT_RELAY_HUB = join(home, "relay");
      const settingsPath = join(support, "settings.json");
      const raw = JSON.stringify({ profile: { operatorName: "Fixture Operator" } });
      if (savedProfile) writeFileSync(settingsPath, raw);

      const ordinary = await readOpenScoutSettings({ currentDirectory: projectRoot });
      expect(ordinary.discovery.workspaceRoots).toEqual([scanRoot]);
      const savedOnly = await readOpenScoutSettings({ currentDirectory: projectRoot, includeInferredWorkspaceRoots: false });
      expect(savedOnly.discovery).toMatchObject({ contextRoot: null, workspaceRoots: [] });
      if (savedProfile) {
        expect(savedOnly.profile.operatorName).toBe("Fixture Operator");
        expect(readFileSync(settingsPath, "utf8")).toBe(raw);
      } else {
        expect(existsSync(settingsPath)).toBe(false);
      }

      const contextRoot = join(home, "empty-context");
      const workspaceRoot = join(home, "empty-workspace");
      mkdirSync(contextRoot);
      mkdirSync(workspaceRoot);
      writeFileSync(settingsPath, JSON.stringify({ discovery: { contextRoot, workspaceRoots: [workspaceRoot] } }));
      const saved = await readOpenScoutSettings({ currentDirectory: projectRoot, includeInferredWorkspaceRoots: false });
      expect(saved.discovery).toMatchObject({ contextRoot, workspaceRoots: [workspaceRoot] });
    });
  }

  for (const fixture of [
    { name: "missing file", text: null, expected: "" },
    { name: "nonregular file", text: null, expected: "" },
    { name: "export and comments", text: "# ignored\n  export TELEGRAM_BOT_TOKEN=fixture-export  \n", expected: "fixture-export" },
    { name: "double quotes", text: 'TELEGRAM_BOT_TOKEN="fixture value"\n', expected: "fixture value" },
    { name: "single quotes", text: "TELEGRAM_BOT_TOKEN='fixture single'\n", expected: "fixture single" },
    { name: "first matching assignment", text: "TELEGRAM_BOT_TOKEN=fixture-first\nTELEGRAM_BOT_TOKEN=fixture-second\n", expected: "fixture-first" },
    { name: "literal path metacharacters", text: "TELEGRAM_BOT_TOKEN=fixture-literal\n", expected: "fixture-literal" },
    { name: "home folder fallback", text: null, homeText: "TELEGRAM_BOT_TOKEN=fixture-home\n", expected: "fixture-home" },
  ]) {
    test(`settings env-file reads preserve ${fixture.name} without a shell`, async () => {
      const home = join(tmpdir(), `openscout-env-file-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      testDirectories.add(home);
      const sentinel = join(home, "must-not-run");
      const directory = fixture.name === "literal path metacharacters"
        ? join(home, `workspace space $(touch ${sentinel}) \`touch ${sentinel}\``) : join(home, "workspace");
      mkdirSync(directory, { recursive: true });
      process.env.HOME = home;
      process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "support");
      process.env.OPENSCOUT_CONTROL_HOME = join(home, "control");
      process.env.OPENSCOUT_RELAY_HUB = join(home, "relay");
      process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";
      for (const key of telegramEnvKeys) delete process.env[key];
      if (fixture.name === "nonregular file") mkdirSync(join(directory, ".env.local"));
      else if (fixture.text !== null) writeFileSync(join(directory, ".env.local"), fixture.text);
      if (fixture.homeText) writeFileSync(join(home, ".env.local"), fixture.homeText);
      const settings = await readOpenScoutSettings({ currentDirectory: directory });
      expect(redactUnexpectedToken(settings.bridges.telegram.botToken, fixture.expected)).toBe(fixture.expected);
      expect(existsSync(sentinel)).toBe(false);
    });
  }

  test("configured agent ids use the persisted node qualifier", () => {
    const home = join(tmpdir(), `openscout-stable-node-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const supportDirectory = join(home, "support");
    const projectRoot = join(home, "project");
    testDirectories.add(home);
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    writeFileSync(join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;

    loadOrCreateStableNodeQualifier("Arts-Mac-mini-372.local", supportDirectory);

    expect(buildRelayAgentInstance("studio", projectRoot)).toMatchObject({
      id: "studio.main.arts-mac-mini-local",
      nodeQualifier: "arts-mac-mini-local",
    });
  });

  test("reads repository and worktree branches without requiring git probes", () => {
    const home = join(tmpdir(), `openscout-branch-read-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const repoRoot = join(home, "repo");
    const worktreeRoot = join(home, "worktree");
    const worktreeGitDirectory = join(home, "repo-git", "worktrees", "worktree");
    testDirectories.add(home);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "support");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(worktreeRoot, { recursive: true });
    mkdirSync(worktreeGitDirectory, { recursive: true });
    writeFileSync(join(repoRoot, ".git", "HEAD"), "ref: refs/heads/feature/direct-head\n", "utf8");
    writeFileSync(join(worktreeRoot, ".git"), `gitdir: ${worktreeGitDirectory}\n`, "utf8");
    writeFileSync(join(worktreeGitDirectory, "HEAD"), "ref: refs/heads/codex/worktree-head\n", "utf8");
    clearGitBranchCache();

    expect(buildRelayAgentInstance("repo-agent", repoRoot)).toMatchObject({
      branch: "feature/direct-head",
      workspaceQualifier: "feature-direct-head",
    });
    expect(buildRelayAgentInstance("worktree-agent", worktreeRoot)).toMatchObject({
      branch: "codex/worktree-head",
      workspaceQualifier: "codex-worktree-head",
    });
  });

  test("reads settings without running the clean-slate migration", async () => {
    const home = join(tmpdir(), `openscout-settings-read-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const supportDirectory = join(home, "Library", "Application Support", "OpenScout");
    const controlHome = join(home, ".openscout", "control-plane");
    const relayHub = join(home, ".openscout", "relay");

    testDirectories.add(home);
    mkdirSync(supportDirectory, { recursive: true });
    mkdirSync(controlHome, { recursive: true });
    mkdirSync(relayHub, { recursive: true });
    writeFileSync(join(controlHome, "keep.txt"), "control\n", "utf8");
    writeFileSync(join(relayHub, "keep.txt"), "relay\n", "utf8");
    writeFileSync(join(supportDirectory, "settings.json"), JSON.stringify({
      version: 1,
      profile: { operatorName: "Existing Operator" },
    }), "utf8");

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    process.env.OPENSCOUT_CONTROL_HOME = controlHome;
    process.env.OPENSCOUT_RELAY_HUB = relayHub;

    const settings = await readOpenScoutSettings();

    expect(settings.profile.operatorName).toBe("Existing Operator");
    expect(settings.voice.realtimeEnabled).toBe(false);
    expect(existsSync(join(controlHome, "keep.txt"))).toBe(true);
    expect(existsSync(join(relayHub, "keep.txt"))).toBe(true);
    expect(existsSync(join(supportDirectory, "rpc-runtime-cutover-v1"))).toBe(false);
  });

  test("persists the operator live voice preference", async () => {
    const home = join(tmpdir(), `openscout-voice-settings-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");

    const defaults = await readOpenScoutSettings();
    expect(defaults.voice.realtimeEnabled).toBe(false);
    expect(defaults.voice.playback).toBe("browser");

    const updated = await writeOpenScoutSettings({
      voice: { realtimeEnabled: true },
    });
    expect(updated.voice.realtimeEnabled).toBe(true);
    expect(updated.voice.playback).toBe("browser");
    expect((await readOpenScoutSettings()).voice.realtimeEnabled).toBe(true);

    const spokenOnHost = await writeOpenScoutSettings({
      voice: { playback: "host" },
    });
    expect(spokenOnHost.voice).toEqual({ realtimeEnabled: true, playback: "host" });
    expect((await readOpenScoutSettings()).voice.playback).toBe("host");

    // Unknown modes normalize to the default like every other field; the
    // bogus string is never persisted.
    const rejected = await writeOpenScoutSettings({
      voice: { playback: "phone" as unknown as "host" },
    });
    expect(rejected.voice.playback).toBe("browser");
    expect((await readOpenScoutSettings()).voice.playback).toBe("browser");
  });

  test("a settings write drops the retired apps section", async () => {
    const home = join(tmpdir(), `openscout-retired-apps-settings-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "state");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, "relay");
    const settingsPath = join(home, "state", "settings.json");
    mkdirSync(join(home, "state"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ version: 1, apps: { scoutAppPath: "/Applications/Scout.app", menu: { enabled: true } } }));
    expect(readLegacyAppsSettings(settingsPath)).toEqual({ path: settingsPath, menuEnabled: true, scoutAppPath: "/Applications/Scout.app" });

    await writeOpenScoutSettings({ voice: { playback: "host" } });
    expect(readLegacyAppsSettings(settingsPath)).toBeNull();
    expect((await readOpenScoutSettings()).voice.playback).toBe("host");
  });

  test("persists OpenScout Network discovery settings", async () => {
    const home = join(tmpdir(), `openscout-osn-settings-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");

    const defaults = await readOpenScoutSettings();
    expect(defaults.network.openScoutNetwork.discoveryEnabled).toBe(false);
    expect(defaults.network.openScoutNetwork.pairingRelayUrl).toBe("wss://mesh.oscout.net/v1/relay");

    const settings = await writeOpenScoutSettings({
      network: {
        openScoutNetwork: {
          discoveryEnabled: true,
          rendezvousUrl: "https://mesh.example.test/",
          keepPairingRelayRunning: false,
        },
      },
    });

    expect(settings.network.openScoutNetwork).toEqual({
      discoveryEnabled: true,
      rendezvousUrl: "https://mesh.example.test",
      pairingRelayUrl: "wss://mesh.oscout.net/v1/relay",
      keepPairingRelayRunning: false,
    });
  });

  test("records installed harness skills in the managed install ledger", async () => {
    const home = join(tmpdir(), `openscout-managed-installs-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");

    const report = await installScoutSkillToHarnesses();
    expect(report.source).toBeTruthy();

    const installs = await readManagedInstalls();
    const skillInstalls = installs.filter((entry) => entry.name === "scout-skill");
    const scoutSkillsInstalls = installs.filter((entry) => entry.name === "scout-skills-skill");
    const scoutSwarmInstalls = installs.filter((entry) => entry.name === "scout-swarm-skill");
    expect(scoutSkillsInstalls.some((entry) => entry.harness === "claude" && entry.targetPath?.endsWith("/.claude/skills/scout-skills/SKILL.md"))).toBe(true);
    expect(scoutSwarmInstalls.some((entry) => entry.harness === "claude" && entry.targetPath?.endsWith("/.claude/skills/scout-swarm/SKILL.md"))).toBe(true);
    expect(scoutSwarmInstalls.some((entry) => entry.harness === "codex" && entry.targetPath?.endsWith("/.agents/skills/scout-swarm/SKILL.md"))).toBe(true);
    expect(skillInstalls.map((entry) => entry.harness).filter(Boolean).sort()).toEqual([
      "claude",
      "codex",
      "grok",
      "pi",
    ]);
    expect(
      skillInstalls.some((entry) =>
        entry.metadata?.installTarget === "opencode"
        || entry.targetPath?.includes("/.config/opencode/skills/scout/")
      ),
    ).toBe(true);
    expect(
      skillInstalls.some((entry) =>
        entry.metadata?.installTarget === "cursor"
        || entry.targetPath?.includes("/.cursor/skills/scout/")
      ),
    ).toBe(true);
    expect(skillInstalls.every((entry) => entry.kind === "skill" && entry.owner === "openscout")).toBe(true);
    expect(skillInstalls.every((entry) => entry.status === "active" && entry.targetPath)).toBe(true);
  });

  test("installs Claude statusline capture and preserves an existing delegate", async () => {
    const home = join(tmpdir(), `openscout-claude-statusline-install-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const settingsPath = join(home, ".claude", "settings.json");

    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      statusLine: {
        type: "command",
        command: "~/.claude/custom-statusline.sh",
        padding: 2,
        refreshInterval: 30,
      },
    }, null, 2), "utf8");

    const report = await installClaudeStatuslineTool();
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      statusLine: Record<string, unknown>;
    };
    const delegate = JSON.parse(readFileSync(resolveClaudeStatuslineDelegatePath(), "utf8")) as {
      command: string;
      statusLine: Record<string, unknown>;
    };
    const wrapper = readFileSync(report.wrapperPath, "utf8");
    const installs = await readManagedInstalls();
    const statuslineInstall = installs.find((entry) => entry.name === "claude-statusline");

    expect(report.status).toBe("installed");
    expect(settings.statusLine.command).toBe(`'${report.wrapperPath}'`);
    expect(settings.statusLine.padding).toBe(2);
    expect(settings.statusLine.refreshInterval).toBe(30);
    expect(delegate.command).toBe("~/.claude/custom-statusline.sh");
    expect(delegate.statusLine.padding).toBe(2);
    expect(wrapper).toContain("statusline claude --delegate");
    expect(statuslineInstall).toEqual(expect.objectContaining({
      kind: "statusline",
      owner: "openscout",
      status: "active",
      harness: "claude",
    }));
  });

  test("wires the statusline only to a Scout CLI that can run", async () => {
    const home = join(tmpdir(), `openscout-claude-statusline-runnable-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    const scoutCommand = process.env.OPENSCOUT_SCOUT_COMMAND;
    delete process.env.OPENSCOUT_SCOUT_COMMAND;
    mkdirSync(join(home, ".claude"), { recursive: true });

    const report = await installClaudeStatuslineTool().finally(() => {
      if (scoutCommand !== undefined) process.env.OPENSCOUT_SCOUT_COMMAND = scoutCommand;
    });

    // Either an installed `scout`, or (in this checkout) Bun plus the CLI's source
    // entry; never a bare name that isn't on PATH.
    expect(report.status).toBe("installed");
    const execLine = readFileSync(report.wrapperPath, "utf8").match(/^exec\s+(.+)$/mu)?.[1] ?? "";
    const paths = [...execLine.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((path) => existsSync(path))).toBe(true);
  });

  test("does not repoint Claude away from another install's live statusline wrapper", async () => {
    const home = join(tmpdir(), `openscout-claude-statusline-owned-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const settingsPath = join(home, ".claude", "settings.json");
    // The real install's wrapper, still live.
    const liveWrapper = join(home, "Library", "Application Support", "OpenScout", "runtime", "statusline", "claude-statusline.sh");

    testDirectories.add(home);
    process.env.HOME = home;
    // A scratch run (an install smoke test) with its own support directory.
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "scratch-install", "support");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(liveWrapper, ".."), { recursive: true });
    writeFileSync(liveWrapper, "#!/bin/sh\n", "utf8");
    writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: "command", command: `'${liveWrapper}'`, padding: 0 },
    }, null, 2), "utf8");

    const report = await installClaudeStatuslineTool();
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      statusLine: Record<string, unknown>;
    };

    expect(report).toEqual(expect.objectContaining({ status: "skipped", reason: "owned-by-other-install" }));
    expect(settings.statusLine.command).toBe(`'${liveWrapper}'`);
    expect(existsSync(resolveClaudeStatuslineDelegatePath())).toBe(false);
  });

  test("a dev instance's setup leaves Claude's statusline pointing at the installed prod instance", async () => {
    const home = join(tmpdir(), `openscout-claude-statusline-dev-instance-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const settingsPath = join(home, ".claude", "settings.json");
    // Prod's wrapper (installed @openscout/scout), still live.
    const prodWrapper = join(home, ".local", "share", "openscout", "runtime", "statusline", "claude-statusline.sh");
    const originalInstance = process.env.OPENSCOUT_INSTANCE;
    const originalStatuslineInstance = process.env.OPENSCOUT_STATUSLINE_INSTANCE;

    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_INSTANCE = "dev";
    delete process.env.OPENSCOUT_STATUSLINE_INSTANCE;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, ".openscout", "instances", "dev", "support");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(prodWrapper, ".."), { recursive: true });
    writeFileSync(prodWrapper, "#!/bin/sh\n", "utf8");
    const prodSettings = JSON.stringify({
      statusLine: { type: "command", command: `'${prodWrapper}'`, padding: 0 },
    }, null, 2);
    writeFileSync(settingsPath, prodSettings, "utf8");

    try {
      const report = await installClaudeStatuslineTool();
      expect(report).toEqual(expect.objectContaining({ status: "skipped", reason: "non-prod-instance" }));
      expect(readFileSync(settingsPath, "utf8")).toBe(prodSettings);
      expect(existsSync(report.wrapperPath)).toBe(false);

      // Even with no prod statusline yet, a dev instance does not claim it.
      rmSync(settingsPath);
      const fresh = await installClaudeStatuslineTool();
      expect(fresh).toEqual(expect.objectContaining({ status: "skipped", reason: "non-prod-instance" }));
      expect(existsSync(settingsPath)).toBe(false);
    } finally {
      if (originalInstance === undefined) delete process.env.OPENSCOUT_INSTANCE;
      else process.env.OPENSCOUT_INSTANCE = originalInstance;
      if (originalStatuslineInstance === undefined) delete process.env.OPENSCOUT_STATUSLINE_INSTANCE;
      else process.env.OPENSCOUT_STATUSLINE_INSTANCE = originalStatuslineInstance;
    }
  });

  test("reclaims Claude's statusline from a deleted install's wrapper without adopting it as a delegate", async () => {
    const home = join(tmpdir(), `openscout-claude-statusline-reclaim-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const settingsPath = join(home, ".claude", "settings.json");
    const deadWrapper = join(home, "gone-install", "support", "runtime", "statusline", "claude-statusline.sh");

    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: "command", command: `'${deadWrapper}'`, padding: 0 },
    }, null, 2), "utf8");

    const report = await installClaudeStatuslineTool();
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      statusLine: Record<string, unknown>;
    };

    expect(report.status).toBe("installed");
    expect(settings.statusLine.command).toBe(`'${report.wrapperPath}'`);
    // The dead wrapper is Scout's own, not a user statusline to delegate to.
    expect(existsSync(resolveClaudeStatuslineDelegatePath())).toBe(false);
  });

  test("resolves the configured setup context root from persisted settings when no env override is present", async () => {
    const home = join(tmpdir(), `openscout-setup-context-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sourceRoot = join(home, "dev");
    const configuredRoot = join(sourceRoot, "alpha");
    const unrelatedCwd = join(home, "scratch");

    testDirectories.add(home);
    mkdirSync(configuredRoot, { recursive: true });
    mkdirSync(unrelatedCwd, { recursive: true });

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";
    delete process.env.OPENSCOUT_SETUP_CWD;

    await writeOpenScoutSettings({
      discovery: {
        contextRoot: configuredRoot,
        workspaceRoots: [sourceRoot],
        includeCurrentRepo: true,
      },
    }, {
      currentDirectory: configuredRoot,
    });

    expect(resolveOpenScoutSetupContextRoot({ fallbackDirectory: unrelatedCwd })).toBe(configuredRoot);
  });

  test("prefers OPENSCOUT_SETUP_CWD over persisted settings when explicitly provided", async () => {
    const home = join(tmpdir(), `openscout-setup-context-env-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sourceRoot = join(home, "dev");
    const configuredRoot = join(sourceRoot, "alpha");
    const overrideRoot = join(home, "override");

    testDirectories.add(home);
    mkdirSync(configuredRoot, { recursive: true });
    mkdirSync(overrideRoot, { recursive: true });

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";

    await writeOpenScoutSettings({
      discovery: {
        contextRoot: configuredRoot,
        workspaceRoots: [sourceRoot],
        includeCurrentRepo: true,
      },
    }, {
      currentDirectory: configuredRoot,
    });

    process.env.OPENSCOUT_SETUP_CWD = overrideRoot;
    expect(resolveOpenScoutSetupContextRoot()).toBe(overrideRoot);
  });

  test.each([
    { settings: {}, expected: "claude_stream_json" },
    { settings: { defaultTransport: "tmux" as const }, expected: "tmux" },
    { settings: { defaultTransport: "claude_stream_json" as const }, expected: "claude_stream_json" },
  ])("new Claude project profiles use $expected with agent settings $settings", async ({ settings, expected }) => {
    delete process.env.OPENSCOUT_CLAUDE_TRANSPORT;
    const home = join(tmpdir(), `openscout-setup-claude-transport-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sourceRoot = join(home, "dev");
    const projectRoot = join(sourceRoot, "claude-project");

    testDirectories.add(home);
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    writeFileSync(join(projectRoot, "CLAUDE.md"), "# Claude project\n", "utf8");

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";

    await writeOpenScoutSettings({
      agents: {
        defaultHarness: "claude",
        ...settings,
      },
      discovery: {
        workspaceRoots: [sourceRoot],
        includeCurrentRepo: true,
      },
    }, {
      currentDirectory: projectRoot,
    });

    const setup = await initializeOpenScoutSetup({ currentDirectory: projectRoot });
    const manifest = JSON.parse(readFileSync(join(projectRoot, ".openscout", "project.json"), "utf8")) as {
      agent?: {
        runtime?: {
          profiles?: {
            claude?: { transport?: string };
          };
        };
      };
    };

    expect(setup.createdProjectConfig).toBe(true);
    expect(manifest.agent?.runtime?.profiles?.claude?.transport).toBe(expected);
  });

  test("walks source roots recursively and records harness evidence per project", async () => {
    const home = join(tmpdir(), `openscout-setup-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sourceRoot = join(home, "dev");
    const repoAlpha = join(sourceRoot, "alpha");
    const repoBeta = join(sourceRoot, "group", "beta");
    const repoMono = join(sourceRoot, "mono");
    const nestedPackage = join(repoMono, "packages", "ui");

    testDirectories.add(home);
    mkdirSync(sourceRoot, { recursive: true });

    mkdirSync(join(repoAlpha, ".git"), { recursive: true });
    writeFileSync(join(repoAlpha, "AGENTS.md"), "# Alpha\n", "utf8");
    writeFileSync(join(repoAlpha, "CLAUDE.md"), "# Alpha\n", "utf8");
    mkdirSync(join(repoAlpha, ".codex", "environments"), { recursive: true });
    writeFileSync(
      join(repoAlpha, ".codex", "environments", "environment.toml"),
      [
        "version = 1",
        'name = "Alpha Workspace"',
        "",
        "[setup]",
        'script = "npm install\\nnpm run build"',
        "",
        "[[actions]]",
        'name = "Run"',
        'icon = "play"',
        'command = "npm start"',
        "",
      ].join("\n"),
      "utf8",
    );

    mkdirSync(repoBeta, { recursive: true });
    writeFileSync(join(repoBeta, "AGENTS.md"), "# Beta\n", "utf8");

    mkdirSync(join(repoMono, ".git"), { recursive: true });
    mkdirSync(nestedPackage, { recursive: true });
    writeFileSync(join(nestedPackage, "AGENTS.md"), "# Nested package\n", "utf8");

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";
    mkdirSync(join(home, ".claude", "projects", encodeClaudeProjectsSlug(repoAlpha), "memory"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "projects", encodeClaudeProjectsSlug(repoAlpha), "session.jsonl"),
      `${JSON.stringify({ cwd: join(repoAlpha, "apps", "desktop"), gitBranch: "feature/alpha" })}\n`,
      "utf8",
    );
    writeFileSync(
      join(home, ".claude", "projects", encodeClaudeProjectsSlug(repoAlpha), "memory", "MEMORY.md"),
      "# Alpha memory\n",
      "utf8",
    );

    await writeOpenScoutSettings({
      discovery: {
        workspaceRoots: [sourceRoot],
        includeCurrentRepo: true,
      },
    }, {
      currentDirectory: repoAlpha,
    });

    const setup = await initializeOpenScoutSetup({ currentDirectory: repoAlpha });
    const relativePaths = setup.projectInventory.map((project) => project.relativePath).sort();

    expect(relativePaths).toEqual(["alpha", "group/beta", "mono"]);
    const alphaGitignore = readFileSync(join(repoAlpha, ".gitignore"), "utf8");
    expect(alphaGitignore).toContain(".openscout/*.local.*");
    expect(alphaGitignore).toContain(".openscout/view.json");
    expect(alphaGitignore).not.toContain(".openscout/project.json");
    expect(alphaGitignore).not.toContain(".openscout/settings.json");

    const alpha = setup.projectInventory.find((project) => project.relativePath === "alpha");
    expect(alpha?.registrationKind).toBe("configured");
    expect(alpha?.harnesses.map((harness) => harness.harness).sort()).toEqual(["claude", "codex", "grok"]);
    const alphaManifest = JSON.parse(readFileSync(join(repoAlpha, ".openscout", "project.json"), "utf8")) as {
      project: { name: string };
      agent?: {
        runtime?: {
          defaultHarness?: string;
          profiles?: {
            claude?: { transport?: string };
          };
        };
      };
      environment?: {
        setup?: { default?: string };
        actions?: Array<{ name: string; scripts?: { default?: string } }>;
      };
      imports?: {
        codex?: { sourcePath?: string; environment?: { actions?: Array<{ name: string }> } };
        claude?: { sourcePath?: string; memoryPath?: string; gitBranches?: string[] };
      };
    };
    expect(alphaManifest.project.name).toBe("Alpha Workspace");
    expect(alphaManifest.agent?.runtime?.defaultHarness).toBe("claude");
    expect(alphaManifest.agent?.runtime?.profiles?.claude?.transport).toBe("claude_stream_json");
    expect(alphaManifest.environment?.setup?.default).toBe("npm install\nnpm run build");
    expect(alphaManifest.environment?.actions?.map((action) => action.name)).toEqual(["Run"]);
    expect(alphaManifest.environment?.actions?.[0]?.scripts?.default).toBe("npm start");
    expect(alphaManifest.imports?.codex?.sourcePath).toBe(join(repoAlpha, ".codex", "environments", "environment.toml"));
    expect(alphaManifest.imports?.codex?.environment?.actions?.map((action) => action.name)).toEqual(["Run"]);
    expect(alphaManifest.imports?.claude?.sourcePath).toBe(join(home, ".claude", "projects", encodeClaudeProjectsSlug(repoAlpha)));
    expect(alphaManifest.imports?.claude?.memoryPath).toBe(
      join(home, ".claude", "projects", encodeClaudeProjectsSlug(repoAlpha), "memory", "MEMORY.md"),
    );
    expect(alphaManifest.imports?.claude?.gitBranches).toEqual(["feature/alpha"]);

    const beta = setup.projectInventory.find((project) => project.relativePath === "group/beta");
    expect(beta?.defaultHarness).toBe("codex");
    expect(beta?.harnesses.map((harness) => harness.harness).sort()).toEqual(["codex", "grok"]);

    const mono = setup.projectInventory.find((project) => project.relativePath === "mono");
    expect(mono).toBeTruthy();
    expect(setup.projectInventory.some((project) => project.relativePath === "mono/packages/ui")).toBe(false);

    await initializeOpenScoutSetup({ currentDirectory: repoAlpha });
    const gitignoreLines = readFileSync(join(repoAlpha, ".gitignore"), "utf8").split(/\r?\n/g);
    expect(gitignoreLines.filter((line) => line.trim() === ".openscout/*.local.*")).toHaveLength(1);
    expect(gitignoreLines.filter((line) => line.trim() === ".openscout/view.json")).toHaveLength(1);
  });

  test("creates a project manifest directly in the explicit Relay context root", async () => {
    const home = join(tmpdir(), `openscout-context-root-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sourceRoot = join(home, "dev");

    testDirectories.add(home);
    mkdirSync(sourceRoot, { recursive: true });
    // Bound project discovery to this fixture even when TMPDIR is in a checkout.
    mkdirSync(join(sourceRoot, ".git"));

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";

    await writeOpenScoutSettings({
      discovery: {
        workspaceRoots: [sourceRoot],
        includeCurrentRepo: true,
      },
    }, {
      currentDirectory: sourceRoot,
    });

    const setup = await initializeOpenScoutSetup({ currentDirectory: sourceRoot });

    expect(setup.currentProjectConfigPath).toBe(join(sourceRoot, ".openscout", "project.json"));
    const manifest = JSON.parse(readFileSync(join(sourceRoot, ".openscout", "project.json"), "utf8")) as {
      agent?: {
        runtime?: {
          defaultHarness?: string;
          profiles?: {
            claude?: {
              transport?: string;
            };
          };
        };
      };
    };
    expect(manifest.agent?.runtime?.defaultHarness).toBe("claude");
    expect(manifest.agent?.runtime?.profiles?.claude?.transport).toBe("claude_stream_json");
    const rootGitignore = readFileSync(join(sourceRoot, ".gitignore"), "utf8");
    expect(rootGitignore).toContain(".openscout/*.local.*");
    expect(rootGitignore).toContain(".openscout/view.json");
    expect(rootGitignore).not.toContain(".openscout/project.json");
  });

  test("preserves existing .openscout/project.json ignore entries while adding local-state rules", async () => {
    const home = join(tmpdir(), `openscout-gitignore-preserve-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sourceRoot = join(home, "dev");

    testDirectories.add(home);
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(join(sourceRoot, ".git"));
    writeFileSync(join(sourceRoot, ".gitignore"), "node_modules/\n.openscout/project.json\n", "utf8");

    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
    process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
    process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";

    await writeOpenScoutSettings({
      discovery: {
        workspaceRoots: [sourceRoot],
        includeCurrentRepo: true,
      },
    }, {
      currentDirectory: sourceRoot,
    });

    await initializeOpenScoutSetup({ currentDirectory: sourceRoot });

    const gitignore = readFileSync(join(sourceRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain(".openscout/project.json");
    expect(gitignore).toContain(".openscout/*.local.*");
    expect(gitignore).toContain(".openscout/view.json");
  });

  test("switching defaultHarness to grok normalizes stale foreign defaultTransport to grok_acp while preserving explicit tmux", async () => {
    const home = join(tmpdir(), `openscout-grok-settings-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    testDirectories.add(home);
    process.env.HOME = home;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");

    const updated = await writeOpenScoutSettings({ agents: { defaultHarness: "grok" } });
    expect(updated.agents.defaultHarness).toBe("grok");
    expect(updated.agents.defaultTransport).toBe("grok_acp");

    const explicitTmux = await writeOpenScoutSettings({ agents: { defaultHarness: "grok", defaultTransport: "tmux" } });
    expect(explicitTmux.agents.defaultTransport).toBe("tmux");
  });
});

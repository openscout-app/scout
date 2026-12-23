import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startSharedScoutMcpServer } from "../../mcp/transport/shared-http.ts";
import { resolveLocalMcpProfile } from "../../mcp/local-tool-profile.ts";
import { drainSharedMcpOptIn, readSharedMcpOptIn, writeSharedMcpOptIn } from "@openscout/runtime/extensions";

import {
  enableSharedScoutMcp,
  installScoutMcpForHosts,
  waitForSharedMcpServer,
  parseMcpInstallCommandOptions,
} from "./mcp-install.ts";

// Never infer installed plugins or profiles from the test runner's login.
const cleanHome = mkdtempSync(join(tmpdir(), "scout-mcp-clean-"));
const cleanEnv = { HOME: cleanHome };
afterAll(() => rmSync(cleanHome, { recursive: true, force: true }));

const SHARED_URL = "http://127.0.0.1:43115/mcp";
type Call = { command: string; args: string[] };

function recordingRunner(calls: Call[], getStatus = 0) {
  return (command: string, args: string[]) => {
    calls.push({ command, args });
    return { status: args[1] === "get" ? getStatus : 0, stdout: "", stderr: "" };
  };
}

describe("shared Scout MCP install", () => {
  const noStdio = () => {
    throw new Error("a shared install needs no stdio launcher");
  };

  test("points Codex and Claude Code at the shared URL, replacing their entries, and leaves Zed alone", () => {
    const calls: Call[] = [];
    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["codex", "claude", "zed"],
      force: false,
      dryRun: false,
      sharedUrl: SHARED_URL,
      resolveHostPath: (host) => `/tmp/${host}`,
      resolveLaunchCommand: noStdio,
      run: recordingRunner(calls),
    });
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["installed", "installed", "skipped"]);
    expect(outcomes[2]?.detail).toBe("Skipped zed: it keeps its own Scout MCP server.");
    expect(calls).toEqual([
      { command: "/tmp/codex", args: ["mcp", "get", "scout"] },
      { command: "/tmp/codex", args: ["mcp", "remove", "scout"] },
      { command: "/tmp/codex", args: ["mcp", "add", "scout", "--url", SHARED_URL] },
      { command: "/tmp/claude", args: ["mcp", "get", "scout"] },
      { command: "/tmp/claude", args: ["mcp", "remove", "--scope", "user", "scout"] },
      { command: "/tmp/claude", args: ["mcp", "add", "--scope", "user", "--transport", "http", "scout", SHARED_URL] },
    ]);
  });

  test("preserves native Antigravity entries and only upserts Scout on request", () => {
    const calls: string[][] = [];
    let listing = "scout-alt stdio /somewhere";
    const install = (force = false, dryRun = false) => installScoutMcpForHosts({
      env: cleanEnv, hosts: ["antigravity"], force, dryRun,
      resolveHostPath: () => "agy",
      resolveLaunchCommand: () => ({ command: "/bin/scout", args: ["mcp"] }),
      run: (_command, args) => {
        calls.push(args);
        return { status: 0, stdout: args[1] === "list" ? listing : "", stderr: "" };
      },
    })[0]?.status;
    expect(install(false, true)).toBe("installed");
    expect(calls).toEqual([]);
    expect(install()).toBe("installed");
    expect(calls.at(-1)).toEqual(["mcp", "add", "--type", "stdio", "scout", "/bin/scout", "mcp", "--profile", "lean"]);
    listing = "scout   stdio   /custom/scout";
    expect(install()).toBe("already_installed");
    expect(calls.at(-1)).toEqual(["mcp", "list"]);
    expect(install(true)).toBe("installed");
    expect(calls.filter(args => args[1] === "remove")).toEqual([]);
  });

  test("adds without removing when a host has no scout entry", () => {
    const calls: Call[] = [];
    installScoutMcpForHosts({
      env: cleanEnv, hosts: ["codex"], force: false, dryRun: false, sharedUrl: SHARED_URL,
      resolveHostPath: () => "/tmp/codex", resolveLaunchCommand: noStdio, run: recordingRunner(calls, 1),
    });
    expect(calls.map((call) => call.args[1])).toEqual(["get", "add"]);
  });

  function sharedInput(supportDirectory: string, calls: Call[], overrides: Partial<Parameters<typeof enableSharedScoutMcp>[0]> = {}) {
    return {
      env: cleanEnv,
      hosts: ["codex", "claude"] as Array<"codex" | "claude">,
      dryRun: false,
      supportDirectory,
      instance: { name: "prod", isProd: true },
      port: 43115,
      resolveHostPath: (host: string) => `/tmp/${host}`,
      run: recordingRunner(calls),
      waitForServer: async () => true,
      ...overrides,
    };
  }

  test("refuses on a development instance, since the host configs are global", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    const calls: Call[] = [];
    await expect(enableSharedScoutMcp(sharedInput(dir, calls, { instance: { name: "dev2", isProd: false } })))
      .rejects.toThrow('only on the main instance (this is "dev2")');
    expect(readSharedMcpOptIn(dir)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("takes back its opt-in and changes no host when the server never answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    const calls: Call[] = [];
    let sawOptIn = false;
    await expect(enableSharedScoutMcp(sharedInput(dir, calls, {
      waitForServer: async () => {
        sawOptIn = readSharedMcpOptIn(dir) !== null;
        return false;
      },
    }))).rejects.toThrow("so no host config was changed");
    expect(sawOptIn).toBe(true);
    expect(readSharedMcpOptIn(dir)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("keeps an earlier opt-in when the server does not answer this time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    writeSharedMcpOptIn(dir, 43115, 1);
    await expect(enableSharedScoutMcp(sharedInput(dir, [], { waitForServer: async () => false }))).rejects.toThrow();
    expect(readSharedMcpOptIn(dir)?.enabledAt).toBe(1);
  });

  test("a failed re-enable leaves a draining opt-in draining", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    writeSharedMcpOptIn(dir, 43115, 1);
    drainSharedMcpOptIn(dir);
    let stateWhileWaiting: string | undefined;
    await expect(enableSharedScoutMcp(sharedInput(dir, [], {
      waitForServer: async () => {
        stateWhileWaiting = readSharedMcpOptIn(dir)?.state;
        return false;
      },
    }))).rejects.toThrow();
    expect(stateWhileWaiting).toBe("on");
    expect(readSharedMcpOptIn(dir)?.state).toBe("draining");
  });

  test("writes the opt-in, waits for the server, then switches the hosts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    const calls: Call[] = [];
    const lines = await enableSharedScoutMcp(sharedInput(dir, calls, {
      ...parseMcpInstallCommandOptions(["--host", "claude", "--host", "codex", "--profile=work,git"], {}),
      waitForServer: async (port, profile) => {
        expect(profile).toBe("git,work");
        expect(readSharedMcpOptIn(dir)?.profile).toBe(profile);
        expect(calls).toEqual([]);
        return port === 43115;
      },
    }));
    expect(readSharedMcpOptIn(dir)).toMatchObject({ port: 43115, url: SHARED_URL });
    expect(calls.filter((call) => call.args[1] === "add").length).toBe(2);
    expect(lines[0]).toContain("profile: git,work");
    await expect(enableSharedScoutMcp(sharedInput(dir, calls, {
      profile: parseMcpInstallCommandOptions(["--host", "codex", "--profile=full"], {}).profile,
    }))).rejects.toThrow("let the old sessions exit");
    expect(readSharedMcpOptIn(dir)?.profile).toBe("git,work");
    expect(lines.at(-1)).toContain("New Codex and Claude Code sessions use it.");
  });

  test("dry-run writes nothing and shows the commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    const calls: Call[] = [];
    const lines = await enableSharedScoutMcp(sharedInput(dir, calls, {
      dryRun: true,
      waitForServer: async () => {
        throw new Error("dry-run does not wait for the server");
      },
    }));
    expect(readSharedMcpOptIn(dir)).toBeNull();
    expect(existsSync(join(dir, "shared-mcp.json"))).toBe(false);
    expect(calls).toEqual([]);
    expect(lines[0]).toContain("profile: lean");
    expect(lines).toContain(`[codex] Would run: /tmp/codex mcp add scout --url ${SHARED_URL}`);
  });

  test("dry-run distinguishes opt-in on disk from a live listening server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-shared-mcp-"));
    writeSharedMcpOptIn(dir, { port: 43115, profile: "default" }, 1);

    const downLines = await enableSharedScoutMcp(sharedInput(dir, [], {
      dryRun: true,
      probeServer: async () => ({ reachable: false, profile: null, status: null, error: "ECONNREFUSED" }),
    }));
    expect(downLines[0]).toContain("says \"on\"");
    expect(downLines[0]).toContain("no shared Scout MCP server is listening");
    expect(downLines[0]).toContain("ECONNREFUSED");
    expect(downLines[0]).not.toContain("is already on");

    const upLines = await enableSharedScoutMcp(sharedInput(dir, [], {
      dryRun: true,
      probeServer: async () => ({ reachable: true, profile: "default", status: 200, error: null }),
    }));
    expect(upLines[0]).toContain("is on and listening at");
  });

  test("discovers running service state directory and surfaces both directories on mismatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-shared-mcp-mismatch-"));
    const cliDir = join(root, ".openscout", "state");
    const serviceDir = join(root, "Library", "Application Support", "OpenScout");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(serviceDir, { recursive: true });
    writeSharedMcpOptIn(cliDir, { port: 43115, profile: "default" }, 1);

    const calls: Call[] = [];
    const lines = await enableSharedScoutMcp({
      env: { HOME: root },
      hosts: ["codex"],
      dryRun: false,
      serviceSupportDirectory: serviceDir,
      serviceSupportSource: join(root, "Library", "LaunchAgents", "app.openscout.plist"),
      instance: { name: "prod", isProd: true },
      port: 43115,
      resolveHostPath: () => "/tmp/codex",
      run: recordingRunner(calls),
      waitForServer: async () => true,
    });

    expect(lines[0]).toContain("State directory mismatch");
    expect(lines[0]).toContain(cliDir);
    expect(lines[0]).toContain(serviceDir);
    expect(lines[1]).toContain("not watching");
    expect(readSharedMcpOptIn(serviceDir)?.state).toBe("on");
  });
});

test("a shared install verifies the running profile, not just an answering port", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-install-probe-"));
  const server = startSharedScoutMcpServer({ profile: resolveLocalMcpProfile("git"), env: { ...process.env, OPENSCOUT_STATE_DIR: dir } });
  try {
    expect(await waitForSharedMcpServer(server.port, "git", 0, dir)).toBe(true);
    expect(await waitForSharedMcpServer(server.port, "full", 0, dir)).toBe(false);
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});

describe("parseMcpInstallCommandOptions", () => {
  test("parses repeated hosts and flags", () => {
    const options = parseMcpInstallCommandOptions(
      ["--host", "codex", "--host=claude", "--force", "--dry-run"],
      process.env,
    );

    expect(options).toEqual({
      hosts: ["codex", "claude"],
      force: true,
      dryRun: true,
      shared: false,
    });
    expect(parseMcpInstallCommandOptions(["--shared", "--host", "codex"], process.env).shared).toBe(true);
  });

  test("accepts Antigravity, Zed, Claude Desktop, T3 Code, Cursor, OpenCode, and Hermes and rejects unknown hosts", () => {
    expect(parseMcpInstallCommandOptions(["--host", "antigravity"], process.env).hosts).toEqual(["antigravity"]);
    expect(parseMcpInstallCommandOptions(["--host", "zed"], process.env).hosts).toEqual(["zed"]);
    expect(parseMcpInstallCommandOptions(["--host", "claude-desktop"], process.env).hosts).toEqual(["claude-desktop"]);
    expect(parseMcpInstallCommandOptions(["--host", "t3-code"], process.env).hosts).toEqual(["t3"]);
    expect(parseMcpInstallCommandOptions(["--host", "cursor"], process.env).hosts).toEqual(["cursor"]);
    expect(parseMcpInstallCommandOptions(["--host", "opencode"], process.env).hosts).toEqual(["opencode"]);
    expect(parseMcpInstallCommandOptions(["--host", "hermes"], process.env).hosts).toEqual(["hermes"]);
    expect(() => parseMcpInstallCommandOptions(["--host", "vim"], process.env))
      .toThrow("expected codex, claude, claude-desktop, t3, cursor, opencode, hermes, zed, or antigravity");
  });
});

describe("installScoutMcpForHosts", () => {
  test("reports already-installed hosts without changing them", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["codex", "claude"],
      force: false,
      dryRun: false,
      resolveHostPath: (host) => `/tmp/${host}`,
      resolveLaunchCommand: () => ({
        command: "/tmp/scout",
        args: ["mcp"],
      }),
      run: (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(outcomes).toEqual([
      {
        host: "codex",
        status: "already_installed",
        detail: "Codex already has a scout MCP entry.",
      },
      {
        host: "claude",
        status: "already_installed",
        detail: "Claude Code already has a scout MCP entry.",
      },
    ]);
    expect(calls).toEqual([
      { command: "/tmp/codex", args: ["mcp", "get", "scout"] },
      { command: "/tmp/claude", args: ["mcp", "get", "scout"] },
    ]);
  });

  test("replaces an existing Codex entry when forced", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const responses = [
      { status: 0, stdout: "", stderr: "" },
      { status: 0, stdout: "", stderr: "" },
      { status: 0, stdout: "", stderr: "" },
    ];
    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      ...parseMcpInstallCommandOptions(["--host", "codex", "--force"], { OPENSCOUT_MCP_PROFILE: "full" }),
      resolveHostPath: () => "/tmp/codex",
      resolveLaunchCommand: () => ({
        command: "/tmp/scout",
        args: ["mcp"],
      }),
      run: (command, args) => {
        calls.push({ command, args });
        return responses.shift() ?? { status: 1, stdout: "", stderr: "unexpected call" };
      },
    });

    expect(outcomes).toEqual([
      {
        host: "codex",
        status: "installed",
        detail: "Installed scout MCP for Codex.",
      },
    ]);
    expect(calls).toEqual([
      { command: "/tmp/codex", args: ["mcp", "get", "scout"] },
      { command: "/tmp/codex", args: ["mcp", "remove", "scout"] },
      { command: "/tmp/codex", args: ["mcp", "add", "scout", "--env", "OPENSCOUT_MCP_PROFILE=full", "--", "/tmp/scout", "mcp"] },
    ]);
  });

  test("supports dry-run installs", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      ...parseMcpInstallCommandOptions(["--host", "claude", "--dry-run", "--profile=git,chat"], {}),
      resolveHostPath: () => "/tmp/claude",
      resolveLaunchCommand: () => ({
        command: "/tmp/scout",
        args: ["mcp"],
      }),
      run: (command, args) => {
        calls.push({ command, args });
        return { status: 1, stdout: "", stderr: "missing" };
      },
    });

    expect(outcomes).toEqual([
      {
        host: "claude",
        status: "installed",
        detail: "Would run: /tmp/claude mcp add --scope user scout -- /tmp/scout mcp --profile chat,git",
      },
    ]);
    expect(calls).toEqual([]);
  });
});

test("launch registration uses a stable executable rather than the active package script", async () => {
  const { resolveCurrentScoutMcpLaunchCommand } = await import("./mcp-install.ts");
  expect(resolveCurrentScoutMcpLaunchCommand({ OPENSCOUT_CLI_BIN: process.execPath, PATH: "" }))
    .toEqual({ command: process.execPath, args: ["mcp"] });
});

describe("installScoutMcpForHosts for Zed", () => {
  const launch = { command: "/opt/scout/bin/scout", args: ["mcp"] };

  function installZed(settingsPath: string | null, options: { force?: boolean; dryRun?: boolean } = {}) {
    const [outcome] = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["zed"],
      force: options.force ?? false,
      dryRun: options.dryRun ?? false,
      resolveHostPath: () => settingsPath,
      resolveLaunchCommand: () => launch,
      run: () => {
        throw new Error("Zed installs edit settings.json and run no commands");
      },
    });
    return outcome;
  }

  function settingsFile(): string {
    return join(mkdtempSync(join(tmpdir(), "scout-zed-")), "zed", "settings.json");
  }

  test("creates the settings file when Zed has none yet", () => {
    const settingsPath = settingsFile();

    const zedExpected = { command: "/opt/scout/bin/scout", args: ["mcp", "--profile", "lean"] };
    expect(installZed(settingsPath)).toEqual({
      host: "zed",
      status: "installed",
      detail: `Installed scout MCP for Zed in ${settingsPath}.`,
    });
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      context_servers: { scout: zedExpected },
    });
    expect(existsSync(`${settingsPath}.scout-backup`)).toBe(false);
  });

  test("edits an existing file, keeps its comments, and saves a backup", () => {
    const settingsPath = settingsFile();
    installZed(settingsPath);
    const original = "// my settings\n{\n  \"vim_mode\": true\n}\n";
    writeFileSync(settingsPath, original);

    expect(installZed(settingsPath)?.status).toBe("installed");
    const next = readFileSync(settingsPath, "utf8");
    expect(next.startsWith("// my settings\n{\n  \"vim_mode\": true,\n  \"context_servers\": {")).toBe(true);
    expect(readFileSync(`${settingsPath}.scout-backup`, "utf8")).toBe(original);

    expect(installZed(settingsPath)).toEqual({
      host: "zed",
      status: "already_installed",
      detail: "Zed already has a scout MCP entry.",
    });
  });

  test("leaves a different scout entry unless forced", () => {
    const settingsPath = settingsFile();
    installZed(settingsPath);
    writeFileSync(settingsPath, "{\n  \"context_servers\": {\n    \"scout\": { \"command\": \"scout\" }\n  }\n}\n");

    expect(installZed(settingsPath)).toEqual({
      host: "zed",
      status: "skipped",
      detail: `Zed has a different scout entry in ${settingsPath}. Rerun with --force to replace it.`,
    });
    expect(installZed(settingsPath, { force: true })?.status).toBe("installed");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).context_servers.scout).toEqual({
      command: "/opt/scout/bin/scout",
      args: ["mcp", "--profile", "lean"],
    });
  });

  test("dry-run describes the change without writing", () => {
    const settingsPath = settingsFile();

    expect(installZed(settingsPath, { dryRun: true })).toEqual({
      host: "zed",
      status: "installed",
      detail: `Would add context_servers.scout in ${settingsPath}: /opt/scout/bin/scout mcp --profile lean`,
    });
    expect(existsSync(settingsPath)).toBe(false);
  });

  test("reports a settings file it cannot edit safely without touching it", () => {
    const settingsPath = settingsFile();
    installZed(settingsPath);
    writeFileSync(settingsPath, "{ \"vim_mode\": }");

    const outcome = installZed(settingsPath);
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain("not valid JSON with comments");
    expect(readFileSync(settingsPath, "utf8")).toBe("{ \"vim_mode\": }");
  });

  test("skips Zed when it is not installed", () => {
    expect(installZed(null)).toEqual({
      host: "zed",
      status: "skipped",
      detail: "Skipped zed: Zed not found.",
    });
  });
});

describe("installScoutMcpForHosts for Claude Desktop, T3 Code, Cursor, OpenCode, and Hermes", () => {
  const launch = { command: "/opt/scout/bin/scout", args: ["mcp"] };
  const noopRun = () => ({ status: 0, stdout: "", stderr: "" });

  test("merges mcpServers.scout with full UI profile into T3 Code and Claude Desktop configs and saves backups", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-t3-claude-"));
    const t3Path = join(dir, "t3-settings.json");
    const desktopPath = join(dir, "claude_desktop_config.json");
    writeFileSync(t3Path, JSON.stringify({ providerInstances: { claudeAgent: { enabled: true } } }, null, 2));

    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["t3", "claude-desktop"],
      force: false,
      dryRun: false,
      resolveHostPath: (host) => (host === "t3" ? t3Path : desktopPath),
      resolveLaunchCommand: () => launch,
      run: noopRun,
    });
    expect(outcomes.map((o) => o.status)).toEqual(["installed", "installed"]);
    expect(existsSync(`${t3Path}.scout-backup`)).toBe(true);

    const t3Json = JSON.parse(readFileSync(t3Path, "utf8"));
    expect(t3Json.providerInstances.claudeAgent.enabled).toBe(true);
    expect(t3Json.mcpServers.scout).toEqual({
      command: "/opt/scout/bin/scout",
      args: ["mcp"],
      env: { OPENSCOUT_MCP_PROFILE: "default,chat,routing,operator,apps" },
    });

    const desktopJson = JSON.parse(readFileSync(desktopPath, "utf8"));
    expect(desktopJson.mcpServers.scout.env.OPENSCOUT_MCP_PROFILE).toBe("default,chat,routing,operator,apps");

    // Re-running without changes is idempotent
    const second = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["t3", "claude-desktop"],
      force: false,
      dryRun: false,
      resolveHostPath: (host) => (host === "t3" ? t3Path : desktopPath),
      resolveLaunchCommand: () => launch,
      run: noopRun,
    });
    expect(second.map((o) => o.status)).toEqual(["already_installed", "already_installed"]);
  });

  test("installs OpenCode mcp.scout and Hermes YAML mcp_servers.scout while preserving comments", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-oc-hermes-"));
    const ocPath = join(dir, "opencode.json");
    const hermesPath = join(dir, "config.yaml");
    writeFileSync(
      hermesPath,
      [
        "# Personal Hermes config",
        "model: claude-opus",
        "mcp_servers:",
        "  filesystem:",
        '    command: "npx"',
        '    args: ["-y", "@modelcontextprotocol/server-filesystem"]',
        "other_flag: true",
        "",
      ].join("\n"),
    );

    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["opencode", "hermes"],
      force: false,
      dryRun: false,
      resolveHostPath: (host) => (host === "opencode" ? ocPath : hermesPath),
      resolveLaunchCommand: () => launch,
      run: noopRun,
    });
    expect(outcomes.map((o) => o.status)).toEqual(["installed", "installed"]);

    const ocJson = JSON.parse(readFileSync(ocPath, "utf8"));
    expect(ocJson.$schema).toBe("https://opencode.ai/config.json");
    expect(ocJson.mcp.scout).toEqual({
      type: "local",
      command: ["/opt/scout/bin/scout", "mcp"],
      environment: { OPENSCOUT_MCP_PROFILE: "lean" },
      enabled: true,
    });

    const hermesText = readFileSync(hermesPath, "utf8");
    expect(hermesText).toContain("# Personal Hermes config");
    expect(hermesText).toContain("filesystem:");
    expect(hermesText).toContain("  scout:\n    command: \"/opt/scout/bin/scout\"\n    args: [\"mcp\"]\n    env:\n      OPENSCOUT_MCP_PROFILE: \"lean\"");
    expect(hermesText).toContain("other_flag: true");

    // Re-running is idempotent, and conflicting entry requires --force
    const repeat = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["hermes"],
      force: false,
      dryRun: false,
      resolveHostPath: () => hermesPath,
      resolveLaunchCommand: () => launch,
      run: noopRun,
    });
    expect(repeat[0]?.status).toBe("already_installed");

    const conflict = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["hermes"],
      force: false,
      dryRun: false,
      resolveHostPath: () => hermesPath,
      resolveLaunchCommand: () => ({ command: "/other/scout", args: ["mcp"] }),
      run: noopRun,
    });
    expect(conflict[0]?.status).toBe("skipped");

    const forced = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["hermes"],
      force: true,
      dryRun: false,
      resolveHostPath: () => hermesPath,
      resolveLaunchCommand: () => ({ command: "/other/scout", args: ["mcp"] }),
      run: noopRun,
    });
    expect(forced[0]?.status).toBe("installed");
    expect(readFileSync(hermesPath, "utf8")).toContain('command: "/other/scout"');
  });

  test("adds native tasks to fresh Codex stdio installs only while preserving legacy shared opt-in profiles", async () => {
    const calls: Call[] = [];
    const outcomes = installScoutMcpForHosts({
      env: cleanEnv,
      hosts: ["codex", "claude"],
      force: false,
      dryRun: false,
      resolveHostPath: (host) => `/tmp/${host}`,
      resolveLaunchCommand: () => ({ command: "/tmp/scout", args: ["mcp"] }),
      run: recordingRunner(calls, 1),
    });
    expect(outcomes.map((o) => o.status)).toEqual(["installed", "installed"]);
    expect(calls).toContainEqual({
      command: "/tmp/codex",
      args: ["mcp", "add", "scout", "--env", "OPENSCOUT_MCP_PROFILE=codex", "--", "/tmp/scout", "mcp"],
    });
    expect(calls).toContainEqual({
      command: "/tmp/claude",
      args: ["mcp", "add", "--scope", "user", "scout", "--", "/tmp/scout", "mcp", "--profile", "lean"],
    });

    // Legacy shared opt-in file without explicit profile field preserves "default" on re-run.
    const legacyDir = mkdtempSync(join(tmpdir(), "scout-legacy-shared-"));
    writeSharedMcpOptIn(legacyDir, 43115, 1);
    const legacyLines = await enableSharedScoutMcp({
      env: cleanEnv,
      hosts: ["codex"],
      dryRun: true,
      supportDirectory: legacyDir,
      instance: { name: "prod", isProd: true },
      port: 43115,
      resolveHostPath: () => "/tmp/codex",
      run: recordingRunner([]),
      probeServer: async () => ({ reachable: true, profile: "default", status: 200, error: null }),
    });
    expect(legacyLines[0]).toContain("profile: default");

    // Environment-only OPENSCOUT_MCP_PROFILE (e.g. via scout setup without pre-parsed profile) overrides defaults.
    const envDir = mkdtempSync(join(tmpdir(), "scout-env-profile-"));
    const envOcPath = join(envDir, "opencode.json");
    const envT3Path = join(envDir, "t3.json");
    const envCalls: Call[] = [];
    const envOutcomes = installScoutMcpForHosts({
      env: { ...cleanEnv, OPENSCOUT_MCP_PROFILE: "full" },
      hosts: ["codex", "claude", "opencode", "t3"],
      force: false,
      dryRun: false,
      resolveHostPath: (host) => (host === "opencode" ? envOcPath : host === "t3" ? envT3Path : `/tmp/${host}`),
      resolveLaunchCommand: () => ({ command: "/tmp/scout", args: ["mcp"] }),
      run: recordingRunner(envCalls, 1),
    });
    expect(envOutcomes.map((o) => o.status)).toEqual(["installed", "installed", "installed", "installed"]);
    expect(envCalls).toContainEqual({
      command: "/tmp/codex",
      args: ["mcp", "add", "scout", "--env", "OPENSCOUT_MCP_PROFILE=full", "--", "/tmp/scout", "mcp"],
    });
    expect(envCalls).toContainEqual({
      command: "/tmp/claude",
      args: ["mcp", "add", "--scope", "user", "scout", "--", "/tmp/scout", "mcp", "--profile", "full"],
    });
    expect(JSON.parse(readFileSync(envOcPath, "utf8")).mcp.scout.environment.OPENSCOUT_MCP_PROFILE).toBe("full");
    expect(JSON.parse(readFileSync(envT3Path, "utf8")).mcpServers.scout.env.OPENSCOUT_MCP_PROFILE).toBe("full");

    const envSharedDir = mkdtempSync(join(tmpdir(), "scout-env-shared-"));
    const envSharedLines = await enableSharedScoutMcp({
      env: { ...cleanEnv, OPENSCOUT_MCP_PROFILE: "full" },
      hosts: ["codex"],
      dryRun: true,
      supportDirectory: envSharedDir,
      instance: { name: "prod", isProd: true },
      port: 43115,
      resolveHostPath: () => "/tmp/codex",
      run: recordingRunner([]),
    });
    expect(envSharedLines[0]).toContain("profile: full");

    // Explicit --profile overrides an invalid OPENSCOUT_MCP_PROFILE in --shared mode without throwing.
    const overrideSharedDir = mkdtempSync(join(tmpdir(), "scout-override-shared-"));
    const overrideSharedLines = await enableSharedScoutMcp({
      env: { ...cleanEnv, OPENSCOUT_MCP_PROFILE: "invalid" },
      profile: resolveLocalMcpProfile("full"),
      hosts: ["codex"],
      dryRun: true,
      supportDirectory: overrideSharedDir,
      instance: { name: "prod", isProd: true },
      port: 43115,
      resolveHostPath: () => "/tmp/codex",
      run: recordingRunner([]),
    });
    expect(overrideSharedLines[0]).toContain("profile: full");
  });
});

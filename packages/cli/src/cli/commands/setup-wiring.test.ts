import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { doctorWiredCheck, renderDoctorCheck } from "../doctor-checks.ts";
import { ALL_AUTO_MCP_HOSTS, parseHostSetupOptions, runHostSetup } from "./host-setup.ts";
import { installScoutMcpForHosts } from "./mcp-install.ts";
import { preflightLifecycle, SETUP_HELP } from "../../../bin/lifecycle-preflight.mjs";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "setup-wiring-"));
  function put(file: string, text: string) {
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o700 });
    return path;
  }
  return { home, put, env: { HOME: home, PATH: home },
    [Symbol.dispose]() { rmSync(home, { recursive: true, force: true }); } };
}

async function setupProcess(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../main.ts"), "setup", ...args], {
    cwd, stdout: "pipe", stderr: "pipe", env: { ...env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, stderr).toBe(0);
  return stdout;
}

const local = JSON.stringify({ mcpServers: { "scout-local": { command: "scout", args: ["mcp"] } } });

test("setup preview reads plans without writing or invoking key, service or host tools", async () => {
  using f = fixture();
  for (const tool of ["security", "launchctl", "systemctl", "codex", "claude", "agy", "scout"]) {
    f.put(tool, '#!/bin/sh\necho called >> "$HOME/calls"\nexit 1\n');
  }
  f.put(".codex/config.toml", '[mcp_servers.scout]\ncommand = "scout"\nargs = ["mcp"]');
  f.put(".gemini/config/plugins/scout/mcp_config.json", local);
  const snapshot = () => readdirSync(f.home, { recursive: true }).map(name => {
    const path = join(f.home, String(name));
    const stat = statSync(path);
    return [name, stat.mtimeMs, stat.isFile() ? readFileSync(path, "utf8") : null];
  });
  const before = snapshot();
  const run = async (...args: string[]) => {
    const stdout = await setupProcess(f.home, f.env, ["--dry-run", ...args]);
    expect(snapshot()).toEqual(before);
    return stdout;
  };
  expect(SETUP_HELP.split("\n")[1]).toContain("--dry-run");
  expect(() => preflightLifecycle(["setup", "--dry-run"], f.home, { runtimeHost: "node" })).toThrow("requires Bun");
  const named = JSON.parse(await run("--instance", "preview-test", "--json"));
  expect(named.steps.find((step: { kind: string }) => step.kind === "settings").target).toContain("preview-test");
  const plan = JSON.parse(await run("--json"));
  expect(plan).toMatchObject({ schema: "scout.setup.plan/v2", dryRun: true, extensions: expect.any(Array) });
  expect(plan.steps.map((item: { kind: string }) => item.kind)).toEqual(expect.arrayContaining([
    "skill", "operator-key", "statusline", "identity", "runtime", "service",
  ]));
  expect(plan.mcp.map((item: { host: string }) => item.host)).toEqual(ALL_AUTO_MCP_HOSTS);
  expect(plan.mcp).toContainEqual(expect.objectContaining({ host: "codex", status: "already_installed" }));
  expect(plan.mcp).toContainEqual(expect.objectContaining({ host: "antigravity", status: "already_provided_by_plugin" }));
  expect((await run("--no-mcp")).split("Disabled by --no-mcp.").length - 1).toBe(ALL_AUTO_MCP_HOSTS.length);
}, 15000);

test("repeating named setup preserves every installed file and timestamp", async () => {
  using f = fixture();
  const repo = join(f.home, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  f.put(".claude/settings.json", JSON.stringify({ statusLine: { type: "command", command: "custom" } }));
  const run = async () => {
    const stdout = await setupProcess(repo, {
      ...f.env, OPENSCOUT_SERVICE_ADAPTER: "headless-foreground",
      OPENSCOUT_STATUSLINE_INSTANCE: "repeat-test", OPENSCOUT_SCOUT_COMMAND: "scout",
    }, ["--instance", "repeat-test", "--no-mcp", "--json", "--source-root", repo, "--default-harness", "codex"]);
    const report = JSON.parse(stdout);
    expect(report.claudeStatusline.status).toBe("installed");
    expect(report.scoutSkill.entries.length).toBeGreaterThan(0);
    expect(report.scoutSkill.entries.every((entry: { status: string }) => entry.status === "installed")).toBe(true);
    return readdirSync(f.home, { recursive: true }).sort().flatMap(name => {
      const path = join(f.home, String(name));
      const stat = statSync(path, { bigint: true });
      return stat.isFile() ? [[name, stat.mtimeNs, Bun.hash(readFileSync(path))]] : [];
    });
  };
  const first = await run();
  expect(await run()).toEqual(first);
}, 15000);

test("doctor requires an MCP server launch, not just the Scout executable", () => {
  using f = fixture();
  const check = () => doctorWiredCheck(f.env, host => host === "claude" ? host : null);
  expect(check()).toMatchObject({
    state: "working", detail: "0 of 1 detected MCP hosts wired.",
    harnesses: [{ host: "claude", status: "missing", next: "scout setup claude" }],
  });
  f.put(".claude.json", "{");
  expect(check()).toMatchObject({ state: "impaired", harnesses: [{ status: "invalid" }] });
  const status = (scout: unknown) => {
    f.put(".claude.json", JSON.stringify({ mcpServers: { scout } }));
    return check().harnesses?.[0]?.status;
  };
  for (const entry of [
    { command: "scout" }, { command: "scout", args: ["doctor"] },
    { command: ["scout", "help", "mcp"] }, { command: "scout", args: ["mcp", "install"] },
    { command: "echo", args: ["mcp"] },
  ]) expect(status(entry)).toBe("missing");
  expect(status({ command: ["scout", "mcp", "--profile", "lean"] })).toBe("mcp");
  expect(status({ command: "npx", args: ["-y", "@openscout/scout", "mcp"] })).toBe("mcp");
});

test("active Claude and Codex plugins supply local MCP; disabled or chat-only plugins do not", async () => {
  using f = fixture();
  // claude-scout 0ebf38c and codex-scout daefc81 (inline script abridged).
  const claude = dirname(f.put("plugin/.mcp.json", JSON.stringify({ mcpServers: {
    scout: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/run-scout-mcp.mjs"] },
    "scout-channel": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/run-scout-channel.mjs"] },
  } })));
  f.put(".claude/plugins/installed_plugins.json", JSON.stringify({ plugins: {
    "scout@openscout": [{ scope: "user", installPath: claude }],
  } }));
  f.put(".codex/config.toml", '[plugins."scout@openscout"]\nenabled = true');
  const codexManifest = ".codex/plugins/cache/openscout/scout/1.0/.mcp.json";
  const bashManifest = (script: string) => JSON.stringify({ mcpServers: {
    scout: { command: "bash", args: ["-c", script, "run-scout-mcp.sh"] },
  } });
  f.put(codexManifest, bashManifest(`#!/bin/bash
set -euo pipefail
if command -v scout >/dev/null 2>&1; then
  exec scout mcp "$@"
fi
`));
  const statuses = () => doctorWiredCheck(f.env, host => ["claude", "codex"].includes(host) ? host : null)
    .harnesses?.map(row => row.status);
  expect(statuses()).toEqual(["plugin", "plugin"]);
  const plan = JSON.parse(await setupProcess(f.home, f.env, ["--dry-run", "--json"]));
  for (const host of ["claude", "codex"]) {
    expect(plan.mcp).toContainEqual(expect.objectContaining({ host, status: "already_provided_by_plugin" }));
  }
  const install = () => installScoutMcpForHosts({
    env: f.env, hosts: ["claude", "codex"], dryRun: false, force: false,
    resolveHostPath: () => "host", resolveLaunchCommand: () => ({ command: "scout", args: ["mcp"] }),
    run: () => { throw new Error("unexpected registration"); },
  });
  expect(install().map(item => item.status)).toEqual(["already_provided_by_plugin", "already_provided_by_plugin"]);

  f.put(".claude/settings.json", JSON.stringify({ enabledPlugins: { "scout@openscout": false } }));
  f.put(codexManifest, '{"mcpServers":{"scout-chat-hosted":{"url":"https://example.org"}}}');
  expect(statuses()).toEqual(["missing", "missing"]);
  f.put(".claude/settings.json", "{}");
  f.put("plugin/.mcp.json", JSON.stringify({ mcpServers: {
    scout: { command: "node", args: ["unrelated.mjs", "mcp"] },
  } }));
  f.put(codexManifest, bashManifest("echo scout mcp"));
  expect(statuses()).toEqual(["missing", "missing"]);
}, 15000);

test("legacy Antigravity conflict is actionable in host setup and doctor; direct duplicates are flagged", async () => {
  using f = fixture();
  f.put(".gemini/config/plugins/scout/mcp_config.json", local);
  const legacy = f.put(".gemini/config/plugins/scout-antigravity/mcp_config.json", local);
  const check = () => doctorWiredCheck(f.env, host => host === "antigravity" ? host : null);
  const result = await runHostSetup(parseHostSetupOptions("antigravity", ["--no-hooks"]), undefined, {
    env: f.env, installSkills: async () => ({ source: "fixture", entries: [] }),
    installMcp: async () => { throw new Error("duplicate"); },
  });
  expect(result.mcp?.status).toBe("already_provided_by_plugin");
  expect(result.plugin.detail).toContain("Remove the legacy scout-antigravity");
  expect(check().state).toBe("impaired");
  expect(renderDoctorCheck(check())).toContain("antigravity: duplicate");
  rmSync(dirname(legacy), { recursive: true });
  expect(check().state).toBe("working");
  expect(check().harnesses).toEqual([{ host: "antigravity", status: "plugin" }]);
  f.put(".gemini/config/mcp_config.json", local);
  expect(check().harnesses?.[0]?.status).toBe("duplicate");
});

test("a second setup MCP pass makes no new registrations or config writes", async () => {
  using f = fixture();
  const { setupMcp } = await import("./setup.ts");
  const { createScoutCommandContext } = await import("../context.ts");
  f.put("scout", "#!/bin/sh\nexit 1\n");
  for (const host of ["claude", "codex", "agy"]) {
    f.put(host, `#!/bin/sh
case "$2" in
  get) test -e "$0.add" ;;
  list) if test -e "$0.add"; then echo 'scout stdio'; fi ;;
  add) echo registered >> "$0.add" ;;
  *) exit 1 ;;
esac
`);
  }
  f.put(".cursor/mcp.json", "{}");
  const context = createScoutCommandContext({ env: f.env, cwd: f.home, outputMode: "json" });
  const first = setupMcp(context, true, false);
  const cursor = join(f.home, ".cursor/mcp.json");
  const timestamp = statSync(cursor).mtimeMs;
  const second = setupMcp(context, true, false);
  for (const host of ["codex", "claude", "antigravity", "cursor"]) {
    expect(first.find(item => item.host === host)?.status).toBe("installed");
    expect(second.find(item => item.host === host)?.status).toBe("already_installed");
  }
  expect(statSync(cursor).mtimeMs).toBe(timestamp);
  for (const host of ["claude", "codex", "agy"]) {
    expect(readFileSync(join(f.home, host + ".add"), "utf8")).toBe("registered\n");
  }
});

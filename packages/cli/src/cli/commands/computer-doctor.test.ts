import { expect, test } from "bun:test";
import type { ScoutComputerClient } from "@openscout/runtime";
import { createScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runComputerDoctorCommand } from "./computer-doctor.ts";
import { runComputerCommand } from "./computer.ts";

const readyStatus = {
  available: true, agentConnected: true, driveState: "idle",
  permissions: { accessibility: "granted", screenRecording: "granted" },
};
const standardApp = "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app";
const scoutConfig = '{"mcpServers":{"scout":{"command":"scout","args":["mcp"]}}}';
const config: Record<string, string> = {
  "/System/Library/CoreServices/SystemVersion.plist": "<key>ProductVersion</key><string>14.7.1</string>",
  "/home/test/.claude/settings.json": scoutConfig,
  "/home/test/.codex/config.toml": '[mcp_servers."scout"]\ncommand = "scout"\nargs = ["mcp"]',
  "/home/test/.cursor/mcp.json": scoutConfig,
  "/home/test/.gemini/antigravity/mcp_config.json": scoutConfig,
};
type Client = Parameters<typeof runComputerDoctorCommand>[2];
type Overrides = NonNullable<Parameters<typeof runComputerDoctorCommand>[3]>;

function fixture({ client, files = config, overrides, env }: {
  client?: Partial<Client>;
  files?: Record<string, string>;
  overrides?: Overrides;
  env?: Record<string, string>;
} = {}) {
  const lines: string[] = [];
  const calls: string[] = [];
  const context = createScoutCommandContext({
    cwd: "/", env: { HOME: "/home/test", ...env }, outputMode: "plain",
    stdout: line => lines.push(line), stderr: line => lines.push(line), isTty: false,
  });
  const fakeClient: Client = {
    async status() { calls.push("status"); return readyStatus; },
    async layerStatus() {
      calls.push("layerStatus");
      return { active: false, handoff: { code: "scoped_lease_required" } };
    },
    ...client,
  };
  return { context, lines, calls, run: (args: string[] = ["--json"]) => runComputerDoctorCommand(context, args, fakeClient, {
    platform: "darwin", release: "23.6.0",
    readText: async path => {
      if (Object.hasOwn(files, path)) return files[path]!;
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    },
    isDirectory: async path => path === standardApp,
    ...overrides,
  }) };
}

test("doctor hooks into computer help without probing the host", async () => {
  const { context, lines } = fixture();
  await runComputerCommand(context, ["doctor", "--help"], {} as ScoutComputerClient);
  expect(lines).toEqual(["Usage: scout computer doctor [--strict] [--json]"]);
});

test("reports six ordered readiness checks without acquiring a lease", async () => {
  const { run, lines, calls } = fixture();
  await run(["--strict", "--json"]);
  const report = JSON.parse(lines[0]!);
  expect(report).toMatchObject({ ok: true, verdict: "Ready for scua_*", summary: { pass: 6, warn: 0, fail: 0 } });
  expect(report.checks.map((check: { id: string }) => check.id)).toEqual([
    "platform", "host_app", "host_agent", "permissions", "agent_space", "mcp_clients",
  ]);
  expect(report.checks[0].detail).toContain("14.7.1");
  expect(report.checks[1].detail).toContain(standardApp);
  expect(report.checks[4].detail).toContain("not exercised without a lease");
  expect(calls).toEqual(["status", "layerStatus"]);
});

test("prints permission commands and the app override before failing strict mode", async () => {
  const app = "/test/ScoutComputer.app";
  const { run, lines } = fixture({
    env: { SCOUT_COMPUTER_APP_PATH: app },
    overrides: { isDirectory: async path => path === app },
    client: { async status() {
      return { ...readyStatus, permissions: { accessibility: "denied", screenRecording: "denied" } };
    } },
  });
  await expect(run(["--strict"])).rejects.toBeInstanceOf(ScoutCliError);
  expect(lines).toContain(`PASS Host app: Found ${app}.`);
  expect(lines).toContain('  Fix: open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"');
  expect(lines).toContain('  Fix: open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"');
  expect(lines.at(-1)).toBe("1 action needed");
});

test("strict mode tolerates config warnings and does not disclose config contents", async () => {
  const { run, lines } = fixture({ files: {
    ...config,
    "/home/test/.codex/config.toml": '[mcp_servers.scout]\ncommand = "scout"\nenabled = false',
    "/home/test/.cursor/mcp.json": 'broken-config-with-private-data',
  } });
  await run(["--json", "--strict"]);
  const report = JSON.parse(lines[0]!);
  expect(report.summary).toEqual({ pass: 5, warn: 1, fail: 0 });
  expect(report.verdict).toBe("1 action needed");
  expect(report.checks[5].detail).toContain("Codex: not registered; Cursor: config unreadable or invalid");
  expect(report.checks[5].fix).toContain("scout mcp install --host codex --force");
  expect(report.checks[5].fix).toContain('"$HOME/.cursor/mcp.json"');
  expect(lines[0]).not.toContain("private-data");
});

test("non-macOS reports platform failure without contacting the host", async () => {
  const { run, lines, calls } = fixture({ overrides: { platform: "linux" } });
  await expect(run(["--strict", "--json"])).rejects.toBeInstanceOf(ScoutCliError);
  expect(JSON.parse(lines[0]!).checks[0]).toMatchObject({ id: "platform", status: "fail", detail: expect.stringContaining("linux") });
  expect(calls).toEqual([]);
});

test("bounds a stalled host status probe and does not probe the layer", async () => {
  const { run, lines, calls } = fixture({
    client: { status: () => new Promise(() => {}) },
    overrides: { timeoutMs: 1 },
  });
  await run();
  expect(JSON.parse(lines[0]!).checks[2]).toMatchObject({
    id: "host_agent", status: "fail", detail: expect.stringContaining("timed out"),
    fix: 'open "scout-computer://setup"',
  });
  expect(calls).toEqual([]);
});

test("Agent Space distinguishes an old OS from an unexpected layer refusal", async () => {
  const old = fixture({ files: { ...config, "/System/Library/CoreServices/SystemVersion.plist": "<key>ProductVersion</key><string>13.7</string>" } });
  await old.run();
  expect(JSON.parse(old.lines[0]!).checks[4]).toMatchObject({ id: "agent_space", status: "fail" });
  const refused = fixture({
    client: { async layerStatus() { return { active: false, handoff: { code: "host_agent_unsupported" } }; } },
  });
  await refused.run();
  expect(JSON.parse(refused.lines[0]!).checks[4]).toMatchObject({ id: "agent_space", status: "warn" });
});

test("doctor fails host_agent with restart guidance when a stale ScoutComputer build is running", async () => {
  const { run, lines } = fixture({
    client: {
      async status() {
        return {
          available: true,
          agentConnected: true,
          driveState: "idle",
          permissions: { accessibility: "granted", screenRecording: "denied" },
          build: { mismatch: true, detail: "Running Scout Computer agent predates the installed app bundle on disk." },
        };
      },
    },
  });
  await run();
  expect(JSON.parse(lines[0]!).checks[2]).toMatchObject({
    id: "host_agent",
    status: "fail",
    detail: expect.stringContaining("buildMismatch=true"),
    fix: expect.stringContaining("scout computer start"),
  });
});

test("recognizes canonical Antigravity plugin MCP config and recommends scout setup antigravity when missing", async () => {
  const { "/home/test/.gemini/antigravity/mcp_config.json": _legacy, ...withoutLegacyAgy } = config;
  const withPlugin = fixture({
    files: {
      ...withoutLegacyAgy,
      "/home/test/.gemini/config/plugins/scout/mcp_config.json": scoutConfig,
    },
  });
  await withPlugin.run(["--strict", "--json"]);
  expect(JSON.parse(withPlugin.lines[0]!)).toMatchObject({
    ok: true,
    summary: { pass: 6, warn: 0, fail: 0 },
  });

  const missingAgy = fixture({ files: withoutLegacyAgy });
  await missingAgy.run(["--json"]);
  const report = JSON.parse(missingAgy.lines[0]!);
  expect(report.checks[5]).toMatchObject({
    id: "mcp_clients",
    status: "warn",
    detail: expect.stringContaining("Antigravity: not registered"),
    fix: "scout setup antigravity",
  });
});

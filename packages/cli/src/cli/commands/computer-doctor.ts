import { readFile, stat } from "node:fs/promises";
import { homedir, release } from "node:os";
import { join } from "node:path";
import type { ScoutComputerClient } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const USAGE = "Usage: scout computer doctor [--strict] [--json]";
const SETUP = 'open "scout-computer://setup"';
const INSTALL = 'open "https://openscout.app"';
const UPGRADE = 'open "x-apple.systempreferences:com.apple.Software-Update-Settings.extension"';
const APP_PATHS = ["Scout", "Scout Desktop"].map(name =>
  `/Applications/${name}.app/Contents/Library/LoginItems/ScoutComputer.app`);
const OS_PLIST = "/System/Library/CoreServices/SystemVersion.plist";
const PROBE_TIMEOUT_MS = 15_000;

type Dependencies = {
  platform: string;
  release: string;
  home: string;
  readText: (path: string) => Promise<string>;
  isDirectory: (path: string) => Promise<boolean>;
  timeoutMs: number;
};
type CheckStatus = "pass" | "warn" | "fail";
const LABELS = {
  platform: "Platform", host_app: "Host app", host_agent: "Host agent",
  permissions: "Permissions", agent_space: "Agent Space", mcp_clients: "MCP clients",
};
type CheckId = keyof typeof LABELS;

function check(id: CheckId, status: CheckStatus, detail: string, fix?: string) {
  return { id, label: LABELS[id], status, detail, ...(fix ? { fix } : {}) };
}

// Bound both host probes independently; a missing responder must not hang the CLI.
async function probe<T>(run: () => Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run).then(value => ({ value }), () => ({ problem: "probe failed" })),
      new Promise<{ problem: string }>(resolve => {
        timer = setTimeout(() => resolve({ problem: "probe timed out" }), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function jsonRegistration(path: string) {
  // Only print this command. It preserves other entries and refuses malformed JSON.
  return `bun -e 'const p = process.argv[1], f = Bun.file(p); const c = await f.exists() ? await f.json() : {}; (c.mcpServers ??= {}).scout = {command:"scout",args:["mcp"]}; await Bun.write(p, JSON.stringify(c,null,2)+"\\n");' "$HOME/${path}"`;
}

const MCP_CLIENTS = [
  { name: "Claude Code", paths: [".claude.json", ".claude/settings.json"], fix: "scout mcp install --host claude --force" },
  { name: "Codex", paths: [".codex/config.toml"], fix: "scout mcp install --host codex --force" },
  { name: "Cursor", paths: [".cursor/mcp.json"], fix: jsonRegistration(".cursor/mcp.json") },
  {
    name: "Antigravity",
    paths: [
      ".gemini/config/plugins/scout/mcp_config.json",
      ".gemini/config/mcp_config.json",
      ".gemini/antigravity-cli/mcp_config.json",
      ".gemini/antigravity/mcp_config.json",
    ],
    fix: "scout setup antigravity",
  },
];

async function mcpCheck(deps: Dependencies) {
  const results = await Promise.all(MCP_CLIENTS.map(async client => {
    const files = await Promise.all(client.paths.map(async path => {
      try {
        const result = await probe(async () => {
          try {
            return await deps.readText(join(deps.home, path));
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
            throw error;
          }
        }, deps.timeoutMs);
        if ("problem" in result) return "unreadable";
        const text = result.value;
        if (text === undefined) return "missing";
        const toml = path.endsWith(".toml");
        const data = record(toml ? Bun.TOML.parse(text) : JSON.parse(text));
        const scout = record(record(data[toml ? "mcp_servers" : "mcpServers"]).scout);
        return scout.enabled !== false && scout.disabled !== true &&
          [scout.command, scout.url, scout.serverUrl].some(value => typeof value === "string" && value.trim())
          ? "registered" : "missing";
      } catch {
        return "unreadable";
      }
    }));
    const status = files.includes("registered") ? "registered" : files.includes("unreadable") ? "config unreadable or invalid" : "not registered";
    return { ...client, status };
  }));
  const missing = results.filter(result => result.status !== "registered");
  return check("mcp_clients", missing.length ? "warn" : "pass",
    results.map(({ name, status }) => `${name}: ${status}`).join("; ") +
      ". Registration only; live scua_* discovery was not tested.",
    missing.map(({ fix }) => fix).join("\n"));
}

async function hostChecks(client: Pick<ScoutComputerClient, "status" | "layerStatus">, deps: Dependencies, macVersion: string) {
  const result = await probe(() => client.status(), deps.timeoutMs);
  const status = "value" in result ? result.value : undefined;
  const statusProblem = "problem" in result ? result.problem : "unavailable";
  const connected = !!status?.agentConnected;
  const available = !!status?.available;
  const buildMismatch = status?.build?.mismatch === true;
  const agent = check(
    "host_agent",
    available && connected && !buildMismatch ? "pass" : "fail",
    status
      ? buildMismatch
        ? `available=${available}, agentConnected=${connected}, buildMismatch=true. ${status.build?.detail ?? "Running Scout Computer predates the installed app bundle on disk; restart Scout Computer."}`
        : `available=${available}, agentConnected=${connected}, driveState=${status.driveState ?? "unknown"}.${!connected ? " Run `scout computer start` to launch the host agent, or open Scout Computer setup." : !available ? " Update Scout Desktop to a host that supports leases." : ""}`
      : `Host status ${statusProblem}; confirm Scout Desktop is running.`,
    buildMismatch
      ? `pkill -x ScoutComputer ScoutComputerAgent; scout computer start`
      : !connected ? (status ? `scout computer start\n${SETUP}` : SETUP) : !available ? INSTALL : undefined,
  );

  const ax = status?.permissions?.accessibility;
  const screen = status?.permissions?.screenRecording;
  const axFix = 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"';
  const screenFix = 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"';
  const permissions = check("permissions", ax === "granted" && screen === "granted" ? "pass" : "fail",
    `Accessibility: ${ax ?? "unknown"}; Screen Recording: ${screen ?? "unknown"}.`,
    !ax || !screen ? SETUP : [ax !== "granted" && axFix, screen !== "granted" && screenFix].filter(Boolean).join("\n"));

  const layer = connected ? await probe(() => client.layerStatus(), deps.timeoutMs) : undefined;
  const major = Number.parseInt(macVersion, 10);
  const supportsSpace = Number.isNaN(major) ? Number.parseInt(deps.release, 10) >= 23 : major >= 14;
  const handoff = layer && "value" in layer ? layer.value?.handoff : undefined;
  const refusal = handoff?.code;
  // A standalone client has no lease. This refusal is expected and is not
  // evidence that virtual display creation or H.264 encoding actually works.
  const probeOk = layer && "value" in layer && (refusal === "scoped_lease_required" || (!refusal && !handoff?.error));
  const space = !supportsSpace
    ? check("agent_space", "fail", "Off-screen virtual display and H.264 require macOS 14 or newer.", UPGRADE)
    : !available || !connected || !probeOk
      ? check("agent_space", "warn", "Off-screen virtual display and H.264 readiness could not be confirmed.", SETUP)
      : check("agent_space", "pass", "macOS and host prerequisites met. Virtual display creation and H.264 encoding are not exercised without a lease.");
  return [agent, permissions, space];
}

export async function runComputerDoctorCommand(
  context: ScoutCommandContext,
  args: string[],
  client: Pick<ScoutComputerClient, "status" | "layerStatus">,
  overrides: Partial<Dependencies> = {},
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(USAGE);
    return;
  }
  if (args.some(arg => arg !== "--strict" && arg !== "--json")) throw new ScoutCliError(USAGE);
  const deps: Dependencies = {
    platform: process.platform, release: release(), home: context.env.HOME || homedir(),
    readText: async path => {
      if (!(await stat(path)).isFile()) throw new Error("Not a regular file");
      return readFile(path, "utf8");
    },
    isDirectory: async path => (await stat(path).catch(() => undefined))?.isDirectory() ?? false,
    timeoutMs: PROBE_TIMEOUT_MS,
    ...overrides,
  };
  const mac = deps.platform === "darwin";
  const override = context.env.SCOUT_COMPUTER_APP_PATH?.trim();
  const paths = override ? [override] : APP_PATHS;
  const [version, found, mcp] = await Promise.all([
    mac ? probe(() => deps.readText(OS_PLIST), deps.timeoutMs).then(result =>
      "value" in result ? /<key>ProductVersion<\/key>\s*<string>([\d.]+)<\/string>/.exec(result.value)?.[1] ?? "" : "") : "",
    mac ? Promise.all(paths.map(path => probe(() => deps.isDirectory(path), deps.timeoutMs)))
      .then(results => paths[results.findIndex(result => "value" in result && result.value)]) : undefined,
    mcpCheck(deps),
  ]);
  const checks = [
    check("platform", mac ? "pass" : "fail", mac
      ? `macOS ${version || `(Darwin ${deps.release})`}.`
      : `Scout Computer needs a macOS host; this host is ${deps.platform} ${deps.release}.`),
    check("host_app", found ? "pass" : mac ? "fail" : "warn", found ? `Found ${found}.`
      : !mac ? "Host app check requires macOS."
      : override ? "ScoutComputer.app not found at SCOUT_COMPUTER_APP_PATH. Correct the path or unset the override."
      : "ScoutComputer.app not found. Install Scout Desktop or set SCOUT_COMPUTER_APP_PATH.",
    mac && !found ? override ? "unset SCOUT_COMPUTER_APP_PATH" : INSTALL : undefined),
    ...(mac ? await hostChecks(client, deps, version) : (["host_agent", "permissions", "agent_space"] as const)
      .map(id => check(id, "warn", "Check requires a macOS host."))),
    mcp,
  ];
  const actions = checks.filter(entry => entry.status !== "pass").length;
  const ok = actions === 0;
  const verdict = ok ? "Ready for scua_*" : `${actions} ${actions === 1 ? "action" : "actions"} needed`;
  const summary = { pass: checks.filter(entry => entry.status === "pass").length, warn: checks.filter(entry => entry.status === "warn").length, fail: checks.filter(entry => entry.status === "fail").length };
  if (context.output.mode === "json" || args.includes("--json")) {
    context.output.writeText(JSON.stringify({ ok, verdict, summary, checks }, null, 2));
  } else {
    for (const entry of checks) {
      context.output.writeText(`${entry.status.toUpperCase()} ${entry.label}: ${entry.detail}`);
      for (const fix of entry.fix?.split("\n") ?? []) context.output.writeText(`  Fix: ${fix}`);
    }
    context.output.writeText(verdict);
  }
  if (summary.fail && args.includes("--strict")) throw new ScoutCliError(verdict);
}

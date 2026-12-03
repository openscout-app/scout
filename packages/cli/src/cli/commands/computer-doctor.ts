import { existsSync, readFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import type { ComputerStatus } from "@openscout/protocol";

export type DoctorCheck = { id: string; label: string; status: "PASS" | "WARN" | "FAIL"; detail: string; fix?: string };
export type ComputerDoctorReport = { ok: boolean; summary: string; checks: DoctorCheck[] };
export type ComputerDoctorProbes = {
  platform: string; version: string; home: string; appPath?: string;
  exists: (path: string) => boolean; read: (path: string) => string;
  status: () => Promise<ComputerStatus>;
};

export async function computerDoctor(p: ComputerDoctorProbes): Promise<ComputerDoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (id: string, label: string, status: DoctorCheck["status"], detail: string, fix?: string) => checks.push({ id, label, status, detail, ...(fix ? { fix } : {}) });
  const mac = p.platform === "darwin";
  add("platform", "Platform", mac ? "PASS" : "FAIL", mac ? `macOS (Darwin ${p.version})` : `Scout Computer requires macOS; this host is ${p.platform}.`, mac ? undefined : "Run scout computer doctor on a macOS host.");
  const paths = [p.appPath, "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app", "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app"].filter((v): v is string => !!v);
  const app = mac && paths.find(p.exists);
  add("host_app", "Host app", app ? "PASS" : "FAIL", app ? `Found ${app}` : "ScoutComputer.app not found in the checked locations.", app ? undefined : "Install Scout on the host, then open Scout and complete setup.");
  let status: ComputerStatus | undefined;
  if (mac) { try { status = await p.status(); } catch { /* Report offline below. */ } }
  const connected = !!status?.available && !!status.agentConnected;
  add("host_agent", "Host agent", connected ? "PASS" : "FAIL", connected ? "Runtime reached Scout Computer; agent connected. Version is not exposed by status." : status?.reason ?? "Scout Computer is not connected to the runtime.", connected ? undefined : "open 'scout-computer://setup'");
  for (const [key, label, pane] of [["accessibility", "Accessibility", "Privacy_Accessibility"], ["screenRecording", "Screen Recording", "Privacy_ScreenCapture"]] as const) {
    const value = status?.permissions?.[key];
    add(`permissions.${key}`, label, value === "granted" ? "PASS" : value ? "FAIL" : "WARN", value ?? "Permission status unavailable.", value === "granted" ? undefined : `open "x-apple.systempreferences:com.apple.preference.security?${pane}"`);
  }
  add("agent_space", "Agent space", "WARN", "Virtual display and hardware H.264 readiness are not exposed by the current status API; not verified.", "open 'scout-computer://setup'");
  const clients = [
    ["claude", "Claude Code", join(p.home, ".claude.json"), "scout mcp install --host claude"],
    ["codex", "Codex", join(p.home, ".codex", "config.toml"), "scout mcp install --host codex"],
    ["cursor", "Cursor", join(p.home, ".cursor", "mcp.json"), `python3 -c 'import json,pathlib; p=pathlib.Path.home()/".cursor/mcp.json"; p.parent.mkdir(parents=True,exist_ok=True); d=json.loads(p.read_text()) if p.exists() else {}; d.setdefault("mcpServers",{})["scout"]={"command":"scout","args":["mcp"]}; p.write_text(json.dumps(d,indent=2)+"\\n")'`],
    ["antigravity", "Antigravity", join(p.home, ".gemini", "config", "mcp_config.json"), "scout mcp install --host antigravity"],
  ] as const;
  for (const [id, label, path, fix] of clients) {
    let found = false; let invalid = false;
    try { const raw = p.read(path); if (id === "codex") found = /^\s*\[mcp_servers\.scout\]\s*(?:#.*)?$/m.test(raw); else { const config = JSON.parse(raw); found = !!config?.mcpServers?.scout; } } catch { invalid = p.exists(path); }
    add(`mcp_clients.${id}`, label, found ? "PASS" : "WARN", found ? "Scout MCP entry found; tool availability not verified." : invalid ? "Config could not be read or parsed." : "No user-level Scout MCP entry found.", found ? undefined : fix);
  }
  const actions = checks.filter(c => c.status !== "PASS").length;
  return { ok: actions === 0, summary: actions ? `${actions} actions needed or checks unverified` : "Ready for scua_*", checks };
}
export function defaultDoctorProbes(status: ComputerDoctorProbes["status"], env: NodeJS.ProcessEnv): ComputerDoctorProbes {
  return { platform: process.platform, version: release(), home: homedir(), appPath: env.SCOUT_COMPUTER_APP_PATH, exists: existsSync, read: path => readFileSync(path, "utf8"), status };
}
export function formatComputerDoctor(report: ComputerDoctorReport): string {
  return [...report.checks.flatMap(c => [`${c.status}  ${c.label}: ${c.detail}`, ...(c.fix ? [`      ${c.fix}`] : [])]), "", report.summary].join("\n");
}

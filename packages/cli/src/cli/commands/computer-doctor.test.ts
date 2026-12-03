import { describe, expect, test } from "bun:test";
import { computerDoctor, formatComputerDoctor, type ComputerDoctorProbes } from "./computer-doctor.ts";

function fixture(): ComputerDoctorProbes {
  const files: Record<string, string> = {
    "/home/.claude.json": '{"mcpServers":{"scout":{"command":"scout"}}}',
    "/home/.codex/config.toml": '[mcp_servers.scout]\ncommand = "scout"',
    "/home/.cursor/mcp.json": '{"mcpServers":{"scout":{}}}',
    "/home/.gemini/config/mcp_config.json": '{"mcpServers":{"scout":{}}}',
  };
  return { platform: "darwin", version: "24.0", home: "/home", appPath: "/app", exists: path => path === "/app" || path in files, read: path => { if (!(path in files)) throw Error(); return files[path]!; }, status: async () => ({ available: true, agentConnected: true, permissions: { accessibility: "granted", screenRecording: "granted" } }) };
}
const check = (r: Awaited<ReturnType<typeof computerDoctor>>, id: string) => r.checks.find(c => c.id === id)!;
describe("computer doctor", () => {
  test("reports a healthy host without claiming unobservable agent space", async () => {
    const r = await computerDoctor(fixture());
    expect(check(r, "host_agent").status).toBe("PASS");
    expect(check(r, "host_app").status).toBe("PASS");
    expect(check(r, "agent_space").status).toBe("WARN");
    expect(r.checks.filter(c => c.id.startsWith("mcp_clients.")).every(c => c.status === "PASS")).toBe(true);
    expect(formatComputerDoctor(r)).toContain("WARN  Agent space");
    expect(JSON.parse(JSON.stringify(r)).checks).toEqual(r.checks);
  });
  test("reports missing permissions and remedies", async () => {
    const p = fixture(); p.status = async () => ({ available: true, agentConnected: true, permissions: { accessibility: "denied", screenRecording: "denied" } });
    const r = await computerDoctor(p);
    expect(check(r, "permissions.accessibility").fix).toContain("Privacy_Accessibility");
    expect(check(r, "permissions.screenRecording").fix).toContain("Privacy_ScreenCapture");
  });
  test("reports missing app and non-macOS without calling the host", async () => {
    const p = fixture(); p.platform = "linux"; p.exists = () => false; p.status = async () => { throw Error("must not call"); };
    const r = await computerDoctor(p); expect(check(r, "platform").status).toBe("FAIL"); expect(check(r, "host_app").status).toBe("FAIL");
  });
  test("reports absent or malformed client configs without crashing", async () => {
    const p = fixture(); p.read = () => { throw Error(); };
    const r = await computerDoctor(p); expect(check(r, "mcp_clients.codex").status).toBe("WARN"); expect(check(r, "mcp_clients.claude").fix).toContain("scout mcp install");
  });
});

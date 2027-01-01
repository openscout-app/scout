import { required } from "../errors.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  EXPECTED_PLUGIN_VERSION,
  inspectHostIntegrations,
  renderIntegrationsStatus,
} from "../integrations-status-wiring.ts";

function makeFixture() {
  const home = mkdtempSync(join(tmpdir(), "scout-integrations-status-"));
  const put = (rel: string, content: string) => {
    const full = join(home, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    return full;
  };
  return {
    home,
    put,
    env: { HOME: home, OPENSCOUT_HOME: join(home, ".openscout"), PATH: "" },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("inspectHostIntegrations", () => {
  test("detects split Antigravity plugins (scout + scout-antigravity) as duplicate and healthy once unified", () => {
    using f = makeFixture();
    f.put(".gemini/config/plugins/scout/plugin.json", JSON.stringify({ name: "scout", version: EXPECTED_PLUGIN_VERSION }));
    f.put(".gemini/config/plugins/scout/mcp_config.json", JSON.stringify({
      mcpServers: {
        scout: {
          command: "scout",
          args: ["mcp"],
          env: { OPENSCOUT_MCP_PROFILE: "default,chat,routing,operator,apps,tasks" },
        },
      },
    }));
    f.put(".gemini/config/plugins/scout-antigravity/plugin.json", JSON.stringify({ name: "scout-antigravity", version: "0.2.0" }));

    const splitReport = inspectHostIntegrations({
      homeDir: f.home,
      env: f.env,
      resolveHost: (host) => (host === "antigravity" ? "/usr/local/bin/agy" : null),
      resolveBin: () => null,
    });
    const splitAgy = required(splitReport.items.find((i) => i.id === "antigravity"), "splitReport.items.find");
    expect(splitAgy.status).toBe("duplicate");
    expect(splitAgy.driftReasons.some((r) => r.includes("scout-antigravity"))).toBe(true);
    expect(splitAgy.docUrl).toBe("https://openscout.app/agy/agents.md");
    expect(splitAgy.agentPrompt).toContain("https://openscout.app/agy/agents.md");

    rmSync(join(f.home, ".gemini/config/plugins/scout-antigravity"), { recursive: true, force: true });
    const cleanReport = inspectHostIntegrations({
      homeDir: f.home,
      env: f.env,
      resolveHost: (host) => (host === "antigravity" ? "/usr/local/bin/agy" : null),
      resolveBin: () => null,
    });
    const cleanAgy = required(cleanReport.items.find((i) => i.id === "antigravity"), "cleanReport.items.find");
    expect(cleanAgy.status).toBe("healthy");
    expect(cleanAgy.installedVersion).toBe(EXPECTED_PLUGIN_VERSION);
    expect(cleanAgy.driftReasons).toEqual([]);
  });

  test("flags stale Antigravity plugin version and loose global MCP without plugin mcp_config.json", () => {
    using f = makeFixture();
    f.put(".gemini/config/plugins/scout/plugin.json", JSON.stringify({ name: "scout", version: "0.2.0" }));
    f.put(".gemini/config/mcp_config.json", JSON.stringify({ mcpServers: { scout: { command: "scout", args: ["mcp"] } } }));

    const report = inspectHostIntegrations({
      homeDir: f.home,
      env: f.env,
      resolveHost: (host) => (host === "antigravity" ? "/usr/local/bin/agy" : null),
      resolveBin: () => null,
    });
    const agy = required(report.items.find((i) => i.id === "antigravity"), "report.items.find");
    expect(agy.status).toBe("stale");
    expect(agy.driftReasons.some((r) => r.includes("mcp_config.json"))).toBe(true);
    expect(agy.driftReasons.some((r) => r.includes("0.2.0"))).toBe(true);
  });

  test("flags Antigravity plugin missing OPENSCOUT_MCP_PROFILE (apps/tasks) as stale", () => {
    using f = makeFixture();
    f.put(".gemini/config/plugins/scout/plugin.json", JSON.stringify({ name: "scout", version: EXPECTED_PLUGIN_VERSION }));
    f.put(".gemini/config/plugins/scout/mcp_config.json", JSON.stringify({ mcpServers: { scout: { command: "scout", args: ["mcp"] } } }));

    const report = inspectHostIntegrations({
      homeDir: f.home,
      env: f.env,
      resolveHost: (host) => (host === "antigravity" ? "/usr/local/bin/agy" : null),
      resolveBin: () => null,
    });
    const agy = required(report.items.find((i) => i.id === "antigravity"), "report.items.find");
    expect(agy.status).toBe("stale");
    expect(agy.driftReasons.some((r) => r.includes("OPENSCOUT_MCP_PROFILE"))).toBe(true);
  });

  test("flags legacy Claude Code scout@openscout-dev plugin and Cursor skill-without-MCP as stale", () => {
    using f = makeFixture();
    f.put(".claude/plugins/installed_plugins.json", JSON.stringify({
      version: 2,
      plugins: { "scout@openscout-dev": [{ version: "0.2.0" }] },
    }));
    f.put(".cursor/skills/scout/SKILL.md", "# scout\n");

    const report = inspectHostIntegrations({
      homeDir: f.home,
      env: f.env,
      resolveHost: () => null,
      resolveBin: () => null,
    });
    const claude = required(report.items.find((i) => i.id === "claude"), "report.items.find");
    expect(claude.status).toBe("stale");
    expect(claude.driftReasons.some((r) => r.includes("scout@openscout-dev"))).toBe(true);

    const cursor = required(report.items.find((i) => i.id === "cursor"), "report.items.find");
    expect(cursor.status).toBe("stale");
    expect(cursor.driftReasons.some((r) => r.includes("mcp.json"))).toBe(true);
  });

  test("reports bridges cleanly and renders readable CLI output", () => {
    using f = makeFixture();
    f.put(".openscout/vercel-board.json", JSON.stringify({ vercelBoard: { team: "demo" } }));

    const report = inspectHostIntegrations({
      homeDir: f.home,
      env: f.env,
      resolveHost: () => null,
      resolveBin: () => null,
      hubStatus: { configured: true, hubUrl: "https://hub.openscout.app" },
    });
    expect(report.items.find((i) => i.id === "session-hub")?.status).toBe("healthy");
    expect(report.items.find((i) => i.id === "vercel-board")?.status).toBe("healthy");
    expect(report.items.find((i) => i.id === "slack")?.status).toBe("not_installed");

    const text = renderIntegrationsStatus(report);
    expect(text).toContain("ADE & harness integrations:");
    expect(text).toContain("External bridges & channels:");
    expect(text).toContain("[healthy] Scout Session Hub");
  });
});

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostFacet, HostFacetId, HostInventory } from "./inventory.ts";
import {
  classifyParentHarness,
  collectVersionDrift,
  discoverInstalledScoutPlugins,
  findMcpStdioClients,
  isStdioMcpProcessArgs,
  renderVersionDriftReport,
  SCOUT_VERSION_DRIFT_SCHEMA,
} from "./version-drift.ts";

function makeFacet(id: HostFacetId, overrides: Partial<HostFacet> = {}): HostFacet {
  return {
    id,
    title: id,
    install: "installed",
    run: "running",
    verdict: "ok",
    source: "checkout",
    version: "0.11.2",
    build: null,
    path: "/opt/scout",
    bundles: [],
    processes: [],
    service: null,
    ownership: [],
    findings: [],
    summary: "ok",
    details: {},
    ...overrides,
  };
}

function makeInventory(overrides: Partial<Record<HostFacetId, Partial<HostFacet>>> = {}): HostInventory {
  const facets: Record<HostFacetId, HostFacet> = {
    cli: makeFacet("cli", overrides.cli),
    runtime: makeFacet("runtime", overrides.runtime),
    identity: makeFacet("identity", overrides.identity),
    account: makeFacet("account", overrides.account),
    mesh: makeFacet("mesh", overrides.mesh),
    "shared-mcp": makeFacet("shared-mcp", {
      details: { status: "on", port: 43115, profile: "default", url: "http://127.0.0.1:43115/mcp" },
      ...overrides["shared-mcp"],
    }),
    config: makeFacet("config", overrides.config),
    desktop: makeFacet("desktop", { version: "0.11.2", ...overrides.desktop }),
    desk: makeFacet("desk", overrides.desk),
    computer: makeFacet("computer", overrides.computer),
    web: makeFacet("web", { version: null, details: { url: "http://127.0.0.1:43120" }, ...overrides.web }),
    pairing: makeFacet("pairing", overrides.pairing),
    "browser-companion": makeFacet("browser-companion", overrides["browser-companion"]),
    retired: makeFacet("retired", { install: "missing", run: "stopped", ...overrides.retired }),
  };
  return {
    schema: "scout.host.inventory/v2",
    observedAt: 1_700_000_000_000,
    platform: "darwin",
    arch: "arm64",
    verdict: "ok",
    complete: true,
    unknown: [],
    manifest: { cliVersion: "0.11.2", coreToolCatalogDigest: "abc", source: "live" },
    nextAction: null,
    facets,
    findings: [],
    actions: [],
    ledger: { path: "/tmp/ledger.json", readable: true, rows: [] },
  };
}

describe("version-drift helpers", () => {
  test("classifies stdio scout mcp processes while ignoring serve/install/describe", () => {
    expect(isStdioMcpProcessArgs("/usr/local/bin/scout mcp")).toBe(true);
    expect(isStdioMcpProcessArgs("/opt/bun /repo/packages/cli/bin/scout.mjs mcp --profile lean")).toBe(true);
    expect(isStdioMcpProcessArgs("/usr/local/bin/scout mcp serve --host 127.0.0.1 --port 43115")).toBe(false);
    expect(isStdioMcpProcessArgs("/usr/local/bin/scout mcp install --shared")).toBe(false);
    expect(isStdioMcpProcessArgs("/usr/local/bin/scout mcp describe --json")).toBe(false);
    expect(isStdioMcpProcessArgs("/usr/local/bin/scout status")).toBe(false);
  });

  test("resolves parent harness across wrapper shells and flags superseded stdio children", () => {
    const now = 1_700_000_500_000;
    const distMtime = now - 60_000; // rebuilt 1 minute ago
    const clients = findMcpStdioClients(
      [
        { pid: 10, ppid: 1, command: "Antigravity", args: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", elapsedSeconds: 5000 },
        { pid: 20, ppid: 10, command: "zsh", args: "/bin/zsh -c scout mcp", executable: "/bin/zsh", elapsedSeconds: 3600 },
        { pid: 30, ppid: 20, command: "bun", args: "/opt/bun /opt/scout/bin/scout.mjs mcp", executable: "/opt/bun", elapsedSeconds: 3600 },
        { pid: 40, ppid: 10, command: "bun", args: "/opt/bun /opt/scout/bin/scout.mjs mcp", executable: "/opt/bun", elapsedSeconds: 15 },
      ],
      now,
      distMtime,
    );
    expect(clients.length).toBe(2);
    expect(clients[0]?.pid).toBe(30);
    expect(clients[0]?.parentHarness).toBe("antigravity");
    expect(clients[0]?.superseded).toBe(true);
    expect(clients[1]?.pid).toBe(40);
    expect(clients[1]?.superseded).toBe(false);
    expect(classifyParentHarness("/Applications/Cursor.app/Contents/MacOS/Cursor")).toBe("cursor");
  });

  test("discovers installed Scout harness plugins under standard roots", () => {
    const home = mkdtempSync(join(tmpdir(), "scout-drift-plugins-"));
    try {
      const agyPlugin = join(home, ".gemini", "config", "plugins", "scout");
      mkdirSync(join(agyPlugin, ".claude-plugin"), { recursive: true });
      writeFileSync(join(agyPlugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "scout", version: "0.9.0" }));

      const claudePlugin = join(home, ".claude", "plugins", "claude-scout");
      mkdirSync(claudePlugin, { recursive: true });
      writeFileSync(join(claudePlugin, "plugin.json"), JSON.stringify({ name: "claude-scout", version: "0.11.2" }));

      const found = discoverInstalledScoutPlugins(home);
      expect(found.map((p) => ({ harness: p.harness, id: p.id, version: p.version }))).toEqual([
        { harness: "antigravity", id: "scout", version: "0.9.0" },
        { harness: "claude", id: "claude-scout", version: "0.11.2" },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("collectVersionDrift", () => {
  test("reports up-to-date when every surface matches the disk CLI target", async () => {
    const now = 1_700_000_500_000;
    const report = await collectVersionDrift({
      now: () => now,
      inventory: async () => makeInventory(),
      cliVersionInfo: () => ({
        ok: true,
        schema: "scout.version/v1",
        version: "0.11.2",
        commit: "abc1234",
        source: "checkout",
        executable: "/opt/scout/bin/scout",
        build: { version: "0.11.2", commit: "abc1234", builtAt: "2026-12-23T00:00:00.000Z", stale: false },
      }),
      processes: () => [],
      cliDistMtimeMs: () => now - 10_000,
      probeMcpHealth: async () => ({
        reachable: true, ok: true, version: "0.11.2", profile: "default", pid: 222,
        startedAt: "2026-12-23T00:00:00.000Z", connections: 1, status: 200, error: null,
      }),
      probeMcpStats: async () => ({ reachable: true, profile: "default", version: "0.11.2", pid: 222, connections: 1, status: 200, error: null }),
      probeWebVersion: async () => "0.11.2",
      readInstalledPlugins: () => [],
    });

    expect(report.schema).toBe(SCOUT_VERSION_DRIFT_SCHEMA);
    expect(report.status).toBe("up-to-date");
    expect(report.staleCount).toBe(0);
    expect(report.recommendations).toEqual([]);
  });

  test("flags runtime, shared MCP daemon, web, desktop, and superseded stdio MCP drift with concrete recommendations", async () => {
    const now = 1_700_000_500_000;
    const report = await collectVersionDrift({
      now: () => now,
      inventory: async () => makeInventory({
        runtime: { version: "0.11.0" },
        desktop: { version: "0.10.9" },
      }),
      cliVersionInfo: () => ({
        ok: true,
        schema: "scout.version/v1",
        version: "0.11.2",
        commit: "def5678",
        source: "checkout",
        executable: "/opt/scout/bin/scout",
        build: { version: "0.11.1", commit: "abc1234", builtAt: "2026-12-22T00:00:00.000Z", stale: true },
      }),
      processes: () => [
        { pid: 10, ppid: 1, command: "Antigravity", args: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", elapsedSeconds: 9000 },
        { pid: 36253, ppid: 10, command: "bun", args: "/opt/bun /opt/scout/bin/scout.mjs mcp", executable: "/opt/bun", elapsedSeconds: 7200 },
      ],
      cliDistMtimeMs: () => now - 60_000,
      probeMcpHealth: async () => ({
        reachable: true, ok: true, version: "0.10.5", profile: "default", pid: 90205,
        startedAt: "2026-12-22T00:00:00.000Z", connections: 3, status: 200, error: null,
      }),
      probeMcpStats: async () => ({ reachable: true, profile: "default", version: "0.10.5", pid: 90205, connections: 3, status: 200, error: null }),
      probeWebVersion: async () => "0.11.0",
      readInstalledPlugins: () => [],
    });

    expect(report.status).toBe("stale-processes");
    expect(report.staleCount).toBe(6);
    expect(report.mcpStdioClients).toHaveLength(1);
    expect(report.mcpStdioClients[0]?.parentHarness).toBe("antigravity");
    expect(report.mcpStdioClients[0]?.superseded).toBe(true);
    expect(report.recommendations.some((r) => r.code === "runtime.version-drift")).toBe(true);
    expect(report.recommendations.some((r) => r.code === "mcp-daemon.version-drift")).toBe(true);
    expect(report.recommendations.some((r) => r.code === "mcp-stdio.superseded")).toBe(true);

    const rendered = renderVersionDriftReport(report);
    expect(rendered).toContain("target 0.11.2");
    expect(rendered).toContain("36253");
    expect(rendered).toContain("antigravity");
  });
});

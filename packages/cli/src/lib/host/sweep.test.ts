import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildAncestorPidSet, parseUnattachedTmuxSessions, runHostSweep, SCOUT_HOST_SWEEP_SCHEMA } from "./sweep.ts";
import { isStdioMcpProcessArgs } from "./version-drift.ts";
import { parseDeliverArgs } from "../../cli/commands/deliver.ts";
import type { ProcessRecord } from "./app-lifecycle.ts";

function proc(pid: number, ppid: number, elapsedSeconds: number, args: string): ProcessRecord {
  const first = args.split(/\s+/)[0] ?? "";
  return {
    pid,
    ppid,
    elapsedSeconds,
    command: first,
    executable: first,
    args,
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runHostSweep (scout.host.sweep/v1)", () => {
  test("buildAncestorPidSet protects current pid and its ancestor chain", () => {
    const protectedPids = buildAncestorPidSet(400, [
      proc(100, 1, 500, "/Applications/Antigravity.app"),
      proc(200, 100, 400, "/opt/scout/bin/scout mcp"),
      proc(300, 200, 10, "/bin/zsh -c scout deliver"),
      proc(400, 300, 1, "bun scout.mjs deliver --apply --sweep"),
      proc(500, 100, 900, "/opt/scout/bin/scout mcp"),
    ]);
    expect([...protectedPids].sort((a, b) => a - b)).toEqual([1, 100, 200, 300, 400]);
    expect(protectedPids.has(500)).toBe(false);
  });

  test("syncs Antigravity plugin, removes shadow bun scout binary, recycles stale MCP/studio/sidecar processes, prunes dead sockets, and reaps only idle cardless tmux sessions", async () => {
    const root = makeTempDir("scout-sweep-");
    const home = join(root, "home");
    const pluginsRoot = join(root, "bundled-plugins");
    const checkoutBin = join(root, "checkout", "packages", "cli", "bin", "scout");

    mkdirSync(dirname(checkoutBin), { recursive: true });
    writeFileSync(checkoutBin, "#!/usr/bin/env bash\n", "utf8");

    // Active checkout symlink in ~/.local/bin/scout + stale shadow in ~/.bun/bin/scout + broken symlink
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    mkdirSync(join(home, ".local", "lib", "node_modules", ".bin"), { recursive: true });
    symlinkSync(checkoutBin, join(home, ".local", "bin", "scout"));
    writeFileSync(join(home, ".bun", "bin", "scout"), "#!/usr/bin/env bun\n// old 0.12.0\n", "utf8");
    symlinkSync(join(root, "missing-scout"), join(home, ".local", "lib", "node_modules", ".bin", "scout"));

    // Bundled Antigravity plugin + legacy duplicate on disk
    mkdirSync(join(pluginsRoot, "antigravity", "sidecars", "scout-events"), { recursive: true });
    writeFileSync(join(pluginsRoot, "antigravity", "plugin.json"), JSON.stringify({ name: "scout", version: "0.3.0" }), "utf8");
    writeFileSync(join(pluginsRoot, "antigravity", "sidecars", "scout-events", "bridge.mjs"), "// updated bridge\n", "utf8");
    mkdirSync(join(home, ".gemini", "config", "plugins", "scout-antigravity"), { recursive: true });

    // Sidecar sockets: 71001 dead, 71002 live (needs recycle after plugin update)
    const sockDir = join(home, ".openscout", "run", "agy-app");
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(sockDir, "71001.sock"), "", "utf8");
    writeFileSync(join(sockDir, "71002.sock"), "", "utf8");
    const oldTime = new Date(1_700_000_000_000);
    utimesSync(join(sockDir, "71002.sock"), oldTime, oldTime);

    const signaled: Array<{ pid: number; signal: string }> = [];
    const killedTmux: string[] = [];
    const nowMs = 1_700_010_000_000;

    function dirname(p: string): string {
      return p.slice(0, p.lastIndexOf("/"));
    }

    const result = await runHostSweep({
      home,
      env: { HOME: home, PATH: `${join(home, ".local", "bin")}:${join(home, ".bun", "bin")}` },
      selfPid: 9999,
      now: () => nowMs,
      cliVersion: "0.12.2",
      cliSource: "checkout",
      activeCliPath: join(home, ".local", "bin", "scout"),
      pluginsRoot,
      cliDistMtimeMs: nowMs - 60_000,
      processes: () => [
        // Ancestor MCP server of selfPid (must be protected!)
        proc(9998, 1, 7200, "/opt/bun/bin/bun /repo/scout.mjs mcp"),
        proc(9999, 9998, 2, "bun scout.mjs deliver --apply --sweep"),
        // Unrelated superseded unbridged MCP server (must be recycled)
        proc(50001, 1, 7200, "/opt/bun/bin/bun /repo/scout.mjs mcp --direct-stdio"),
        // Fresh MCP server started 5s ago (must NOT be touched)
        proc(50002, 1, 5, "/opt/bun/bin/bun /repo/scout.mjs mcp"),
        // Retired standalone Studio MCP server (must be retired)
        proc(50003, 1, 99999, "node /opt/studio/bin/scout-studio.mjs mcp --host claude"),
        // Unrelated grep mentioning scout-studio.mjs (must NOT be signaled)
        proc(50004, 1, 99, "rg scout-studio.mjs mcp"),
        // Unrelated third-party main.mjs mcp server (must NOT be signaled)
        proc(50005, 1, 7200, "node /opt/unrelated/main.mjs mcp"),
        // Verified stale Antigravity scout-events sidecar owning 71002.sock
        proc(71002, 1, 7200, "node /opt/plugins/scout/sidecars/scout-events/main.mjs"),
      ],
      isPidAlive: (pid) => pid === 71002,
      signalProcess: (pid, signal) => {
        signaled.push({ pid, signal });
      },
      listTmuxSessions: () => [
        "canvas-replay-preview", // user session -> untouched
        "session-my63rhn0-php38x", // idle cardless session -> reaped
        "session-my80busy-active1", // active flight -> protected
      ],
      listActiveFlightIdentifiers: async () => new Set(["session-my80busy-active1"]),
      killTmuxSession: (name) => {
        killedTmux.push(name);
        return true;
      },
    });

    expect(result.ok).toBe(true);
    expect(result.schema).toBe(SCOUT_HOST_SWEEP_SCHEMA);
    // Plugin synced + legacy retired
    expect(readFileSync(join(home, ".gemini", "config", "plugins", "scout", "sidecars", "scout-events", "bridge.mjs"), "utf8"))
      .toContain("updated bridge");
    expect(existsSync(join(home, ".gemini", "config", "plugins", "scout-antigravity"))).toBe(false);
    // Shadow bun binary + broken symlink removed, active checkout symlink preserved
    expect(existsSync(join(home, ".local", "bin", "scout"))).toBe(true);
    expect(existsSync(join(home, ".bun", "bin", "scout"))).toBe(false);
    expect(existsSync(join(home, ".local", "lib", "node_modules", ".bin", "scout"))).toBe(false);
    // Dead socket pruned
    expect(existsSync(join(sockDir, "71001.sock"))).toBe(false);
    // Exact stale processes signaled; ancestor 9998 & fresh 50002 untouched
    expect(signaled.map((s) => s.pid).sort((a, b) => a - b)).toEqual([50001, 50003, 71002]);
    // Only idle cardless tmux session reaped
    expect(killedTmux).toEqual(["session-my63rhn0-php38x"]);
  });

  test("preserves canonical checkout launcher symlink even when --force runs from a linked worktree", async () => {
    const root = makeTempDir("scout-sweep-worktree-");
    const home = join(root, "home");
    const primaryRepo = join(root, "primary-scout");
    const worktreeRepo = join(root, "worktrees", "scout", "topic");
    mkdirSync(join(primaryRepo, ".git"), { recursive: true });
    mkdirSync(join(primaryRepo, "packages", "cli", "bin"), { recursive: true });
    writeFileSync(join(primaryRepo, "packages", "cli", "package.json"), "{}", "utf8");
    writeFileSync(join(primaryRepo, "packages", "cli", "bin", "scout"), "#!/bin/sh\n", "utf8");

    mkdirSync(join(worktreeRepo, "packages", "cli", "bin"), { recursive: true });
    writeFileSync(join(worktreeRepo, "packages", "cli", "bin", "scout"), "#!/bin/sh\n", "utf8");

    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    symlinkSync(join(primaryRepo, "packages", "cli", "bin", "scout"), join(home, ".local", "bin", "scout"));
    writeFileSync(join(home, ".bun", "bin", "scout"), "#!/usr/bin/env bun\n", "utf8");

    const result = await runHostSweep({
      home,
      env: { HOME: home, PATH: `${join(home, ".local", "bin")}:${join(home, ".bun", "bin")}` },
      force: true,
      cliSource: "checkout",
      activeCliPath: join(worktreeRepo, "packages", "cli", "bin", "scout"),
      skipPlugins: true,
      skipProcesses: true,
      skipTmux: true,
    });

    expect(result.ok).toBe(true);
    expect(existsSync(join(home, ".local", "bin", "scout"))).toBe(true);
    expect(existsSync(join(home, ".bun", "bin", "scout"))).toBe(false);
  });

  test("preserves live plugin symlinks under --force, avoids signaling PID-reused sockets, and skips tmux reaping when runtime is stopped", async () => {
    const root = makeTempDir("scout-sweep-guards-");
    const home = join(root, "home");
    const pluginsRoot = join(root, "bundled-plugins");
    const livePluginTarget = join(root, "dev-antigravity-plugin");

    mkdirSync(join(pluginsRoot, "antigravity"), { recursive: true });
    writeFileSync(join(pluginsRoot, "antigravity", "plugin.json"), JSON.stringify({ name: "scout" }), "utf8");
    mkdirSync(livePluginTarget, { recursive: true });
    writeFileSync(join(livePluginTarget, "plugin.json"), JSON.stringify({ name: "scout", dev: true }), "utf8");

    mkdirSync(join(home, ".gemini", "config", "plugins"), { recursive: true });
    const installedPluginLink = join(home, ".gemini", "config", "plugins", "scout");
    symlinkSync(livePluginTarget, installedPluginLink);

    const sockDir = join(home, ".openscout", "run", "agy-app");
    mkdirSync(sockDir, { recursive: true });
    const reusedSockPath = join(sockDir, "71003.sock");
    writeFileSync(reusedSockPath, "", "utf8");

    const signaled: number[] = [];
    const killedTmux: string[] = [];

    const result = await runHostSweep({
      home,
      env: { HOME: home, PATH: "" },
      force: true,
      brokerStopped: true,
      skipBinaries: true,
      pluginsRoot,
      processes: () => [
        // PID 71003 is alive, but was reused by an unrelated process — must NOT be signaled
        proc(71003, 1, 500, "/Applications/Safari.app/Contents/MacOS/Safari"),
      ],
      isPidAlive: (pid) => pid === 71003,
      signalProcess: (pid) => {
        signaled.push(pid);
      },
      listTmuxSessions: () => ["session-my80busy-active1"],
      killTmuxSession: (name) => {
        killedTmux.push(name);
        return true;
      },
    });

    expect(result.ok).toBe(true);
    expect(lstatSync(installedPluginLink).isSymbolicLink()).toBe(true);
    expect(signaled).toEqual([]);
    expect(existsSync(reusedSockPath)).toBe(false);
    expect(killedTmux).toEqual([]);
    expect(result.items.find((item) => item.category === "tmux")).toMatchObject({
      status: "skipped",
    });
  });

  test("parseUnattachedTmuxSessions excludes sessions with attached clients", () => {
    const raw = [
      "session-my63rhn0-php38x\t0",
      "session-my80live-human1\t1",
      "canvas-work\t2",
      "session-my63idle-detach\t0",
    ].join("\n");
    expect(parseUnattachedTmuxSessions(raw)).toEqual([
      "session-my63rhn0-php38x",
      "session-my63idle-detach",
    ]);
  });

  test("isStdioMcpProcessArgs requires positive Scout ownership for main.mjs/main.ts and parseDeliverArgs accepts --skip-tmux", () => {
    expect(isStdioMcpProcessArgs("node /opt/unrelated/main.mjs mcp")).toBe(false);
    expect(isStdioMcpProcessArgs("node /opt/scoutbook/packages/cli/dist/main.mjs mcp")).toBe(false);
    expect(isStdioMcpProcessArgs("bun /opt/other-tool/src/main.ts mcp")).toBe(false);
    expect(isStdioMcpProcessArgs("node /opt/lib/node_modules/@openscout/scout/dist/node/main.mjs mcp")).toBe(true);
    expect(isStdioMcpProcessArgs("bun /work/scout/packages/cli/src/main.ts mcp")).toBe(true);
    expect(
      parseDeliverArgs([
        "--apply",
        "--sweep",
        "--broker-stopped",
        "--skip-tmux",
        "--skip-web",
        "--skip-desktop",
      ]),
    ).toMatchObject({
      apply: true,
      sweep: true,
      brokerStopped: true,
      skipTmux: true,
      skipWeb: true,
      skipDesktop: true,
    });
  });
});

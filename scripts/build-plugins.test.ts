import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateAllPlugins } from "./build-plugins.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("build-plugins multi-ADE generator", () => {
  test("generates Antigravity, Claude Code, Cursor, and Codex targets from plugins/shared", () => {
    const result = generateAllPlugins(REPO_ROOT);
    expect(result.targets).toEqual(["antigravity", "claude-code", "cursor", "codex"]);

    const shared = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/shared/manifest.json"), "utf8"));

    const agyMcp = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/antigravity/mcp_config.json"), "utf8"));
    expect(agyMcp.mcpServers["scout-local"].env.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.ui);

    const claudePlugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/claude-code/.claude-plugin/plugin.json"), "utf8"));
    expect(claudePlugin.version).toBe(shared.version);
    expect(existsSync(join(REPO_ROOT, "plugins/claude-code/.mcp.json"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/claude-code/hooks/hooks.json"))).toBe(true);

    const cursorMcp = JSON.parse(readFileSync(join(REPO_ROOT, "plugins/cursor/mcp.json"), "utf8"));
    expect(cursorMcp.mcpServers["scout-local"].command).toBe("scout");
    expect(cursorMcp.mcpServers["scout-local"].env.OPENSCOUT_MCP_PROFILE).toBe(shared.profiles.ui);
    expect(existsSync(join(REPO_ROOT, "plugins/cursor/.cursor/rules/scout.mdc"))).toBe(true);

    const codexToml = readFileSync(join(REPO_ROOT, "plugins/codex/config.toml"), "utf8");
    expect(codexToml).toContain(`OPENSCOUT_MCP_PROFILE = "${shared.profiles.cli}"`);
    expect(codexToml).not.toContain(",apps");
  });

  test("shared scout-lifecycle.mjs supports both Antigravity and Claude Code hook payloads", async () => {
    const hookScript = join(REPO_ROOT, "plugins/claude-code/hooks/scout-lifecycle.mjs");
    const tempDir = mkdtempSync(join(tmpdir(), "scout-claude-hook-"));
    const snapshotFile = join(tempDir, "snapshot.json");
    writeFileSync(
      snapshotFile,
      JSON.stringify({
        flights: {
          "flt-claude-1": {
            id: "flt-claude-1",
            state: "running",
            targetAgentId: "dev.air-local",
            metadata: { claudeSessionId: "sess-claude-9" },
          },
        },
      }),
      "utf8",
    );

    async function runHook(payload: Record<string, unknown>) {
      const proc = Bun.spawn(["node", hookScript], {
        env: { ...process.env, OPENSCOUT_HOOK_SNAPSHOT_FILE: snapshotFile },
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return JSON.parse(out);
    }

    try {
      const startOut = await runHook({ hook_event_name: "SessionStart", session_id: "sess-claude-9" });
      expect(startOut.hookSpecificOutput?.additionalContext).toContain("flt-claude-1");

      const stopOut = await runHook({ hook_event_name: "Stop", session_id: "sess-claude-9", stop_hook_active: false });
      expect(stopOut.decision).toBe("block");
      expect(stopOut.reason).toContain("flt-claude-1");

      const stopLoop = await runHook({ hook_event_name: "Stop", session_id: "sess-claude-9", stop_hook_active: true });
      expect(stopLoop).toEqual({});
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

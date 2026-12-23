import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { createSharedScoutTools } from "./shared-tools.ts";
import { resolveLocalMcpProfile } from "./local-tool-profile.ts";

describe("McpServerContext modular registration invariants", () => {
  test("shared tool registration never reads session-scoped env keys across every local profile", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: "/h",
      PATH: process.env.PATH,
      OPENSCOUT_AGENT: "leaked-agent",
      OPENSCOUT_SESSION_ID: "leaked-session",
      CODEX_THREAD_ID: "leaked-codex",
      CLAUDE_CODE_SESSION_ID: "leaked-claude",
      ANTIGRAVITY_CONVERSATION_ID: "leaked-antigravity",
    };

    for (const profileName of ["default", "coordination", "coordination,query", "full"]) {
      const tools = createSharedScoutTools(baseEnv, resolveLocalMcpProfile(profileName));
      const sessionKeys = [...tools.buildTimeReads].filter(
        (key) => !/^(OPENSCOUT_BROKER_|OPENSCOUT_WEB_|SCOUT_WEB_|OPENSCOUT_EXPOSE_)/.test(key),
      );
      expect(sessionKeys, `profile=${profileName}`).toEqual([]);
    }
  });

  test("modular tool registrars never read process.env directly and only access per-call scope through ctx.call()", () => {
    const toolsDir = join(import.meta.dir, "tools");
    const files = readdirSync(toolsDir).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThanOrEqual(8);

    for (const file of files) {
      const source = readFileSync(join(toolsDir, file), "utf8");
      expect(source, `${file} must not read process.env directly`).not.toContain("process.env");
      expect(source, `${file} must not read process.cwd directly`).not.toContain("process.cwd(");
    }
  });
});

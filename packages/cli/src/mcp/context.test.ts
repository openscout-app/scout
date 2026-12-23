import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createSharedScoutTools } from "./transport/shared-tools.ts";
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

    for (const profileName of ["default", "codex", "coordination", "coordination,query", "full"]) {
      const tools = createSharedScoutTools(baseEnv, resolveLocalMcpProfile(profileName));
      const sessionKeys = [...tools.buildTimeReads].filter(
        (key) => !/^(OPENSCOUT_BROKER_|OPENSCOUT_WEB_|SCOUT_WEB_|OPENSCOUT_EXPOSE_)/.test(key),
      );
      expect(sessionKeys, `profile=${profileName}`).toEqual([]);
    }
  });

  test("shared-HTTP codex Canvas resolves workspace and HOME per call across isolated workspaces", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-codex-canvas-scope-"));
    const homeDir = join(root, "home");
    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });
    const fileA = join(workspaceA, "note-a.txt");
    const fileB = join(workspaceB, "note-b.txt");
    writeFileSync(fileA, "alpha workspace artifact", "utf8");
    writeFileSync(fileB, "beta workspace artifact", "utf8");

    try {
      const shared = createSharedScoutTools(
        { HOME: homeDir, PATH: process.env.PATH },
        resolveLocalMcpProfile("codex"),
      );

      const connectWorkspace = async (cwd: string, sessionHome = homeDir) => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = shared.connect({
          env: { HOME: sessionHome, PATH: process.env.PATH },
          currentDirectory: cwd,
          scope: {
            notify: async () => {},
            lifetime: new AbortController().signal,
            flights: new Set<string>(),
          },
        });
        const client = new Client({ name: "codex-scope-test", version: "1.0.0" });
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        return {
          client,
          close: async () => {
            await Promise.all([client.close(), server.close()]);
          },
        };
      };

      const a = await connectWorkspace(workspaceA);
      const b = await connectWorkspace(workspaceB);
      const homeScoped = await connectWorkspace(workspaceB, workspaceB);
      try {
        const resA = await a.client.callTool({
          name: "show",
          arguments: { title: "Alpha", path: "note-a.txt" },
        });
        expect(resA.isError).toBeFalsy();
        expect((resA.structuredContent as { initialPreview?: { content?: string } }).initialPreview?.content).toBe(
          "alpha workspace artifact",
        );

        const resB = await b.client.callTool({
          name: "show",
          arguments: { title: "Beta", path: "note-b.txt" },
        });
        expect(resB.isError).toBeFalsy();
        expect((resB.structuredContent as { initialPreview?: { content?: string } }).initialPreview?.content).toBe(
          "beta workspace artifact",
        );

        // Workspace B cannot escape into workspace A even though both share the same server registration.
        const crossEscape = await b.client.callTool({
          name: "show",
          arguments: { title: "Escape", path: fileA },
        });
        expect(crossEscape.isError).toBe(true);

        // A session whose cwd equals its own per-call HOME is refused even when baseEnv.HOME differs.
        const homeRefused = await homeScoped.client.callTool({
          name: "show",
          arguments: { title: "HomeRoot", path: "note-b.txt" },
        });
        expect(homeRefused.isError).toBe(true);
      } finally {
        await Promise.all([a.close(), b.close(), homeScoped.close()]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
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

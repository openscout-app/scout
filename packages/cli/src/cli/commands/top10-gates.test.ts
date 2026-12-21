import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadScoutCommandHandler } from "./index.ts";
import { defaultMeshBridgeNodeName } from "./mesh-bridge.ts";
import { buildUninstallPlan, executeUninstallPlan, type UninstallDependencies } from "./uninstall.ts";

describe("Top 10 CLI gates (G2, G7, G8)", () => {
  test("defaultMeshBridgeNodeName derives a sanitized hostname instead of 'default'", () => {
    expect(defaultMeshBridgeNodeName("Arts-Mini.local")).toBe("arts-mini");
    expect(defaultMeshBridgeNodeName("MacBook Pro (2).local")).toBe("macbook-pro-2");
    expect(defaultMeshBridgeNodeName("   ")).toBe("default");
  });

  test("top-level `scout logout` routes to auth logout and prints help on --help", async () => {
    const handler = await loadScoutCommandHandler("logout");
    const lines: string[] = [];
    await handler(
      {
        cwd: process.cwd(),
        env: process.env,
        isTty: false,
        outputMode: "plain",
        stdout: (line: string) => lines.push(line),
        stderr: (line: string) => lines.push(line),
        output: {
          writeText: (text: string) => lines.push(text),
          writeJson: (data: unknown) => lines.push(JSON.stringify(data)),
        },
      } as unknown as Parameters<typeof handler>[0],
      ["--help"],
    );
    expect(lines.join("\n")).toContain("scout auth logout");
  });

  test("scout uninstall removes Cursor/Antigravity MCP entries and revokes credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-uninstall-top10-"));
    const prevSupport = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(root, "support");
    try {
      mkdirSync(join(root, ".cursor"), { recursive: true });
      writeFileSync(
        join(root, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            scout: { command: "/usr/local/bin/scout", args: ["mcp"] },
            other: { command: "/usr/local/bin/other", args: ["serve"] },
          },
        }),
      );

      let agyRemoved = false;
      let loggedOut = false;
      const deps: UninstallDependencies = {
        env: { HOME: root, OPENSCOUT_SUPPORT_DIRECTORY: join(root, "support") },
        home: root,
        platform: "darwin",
        findExecutable: (name) => (name === "agy" ? "/usr/local/bin/agy" : null),
        run: (cmd, args) => {
          if (cmd === "/usr/local/bin/agy" && args.join(" ") === "mcp list") {
            return { status: 0, stdout: "scout stdio /usr/local/bin/scout mcp\n", stderr: "" };
          }
          if (cmd === "/usr/local/bin/agy" && args.join(" ") === "mcp remove scout") {
            agyRemoved = true;
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
        uninstallService: async () => undefined,
        removeClaudeHooks: async () => ({ outcome: "absent" }),
        logoutCredentials: async () => {
          loggedOut = true;
          return { removed: true, detail: "Host fleet credential removed and revoked." };
        },
        scriptPath: "",
        appCandidates: [],
        sleep: () => undefined,
      };

      const plan = buildUninstallPlan(deps, { deleteData: false });
      const results = await executeUninstallPlan(plan, deps);

      expect(agyRemoved).toBe(true);
      expect(loggedOut).toBe(true);
      expect(results.find((r) => r.id === "integration:mcp:cursor")?.status).toBe("removed");
      expect(results.find((r) => r.id === "integration:mcp:antigravity")?.status).toBe("removed");
      expect(results.find((r) => r.id === "config:credentials")?.status).toBe("removed");

      const cursorAfter = JSON.parse(readFileSync(join(root, ".cursor", "mcp.json"), "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(cursorAfter.mcpServers.scout).toBeUndefined();
      expect(cursorAfter.mcpServers.other).toBeDefined();
    } finally {
      if (prevSupport === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = prevSupport;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

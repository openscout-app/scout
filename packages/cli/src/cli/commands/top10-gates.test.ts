import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { startScoutMeshMcpBridge } from "../../mcp/transport/mesh-bridge.ts";
import { loadScoutCommandHandler } from "./index.ts";
import { defaultMeshBridgeNodeName } from "./mesh-bridge.ts";
import { buildUninstallPlan, executeUninstallPlan, looksLikeScoutMcpEntry, type UninstallDependencies } from "./uninstall.ts";

const SCOUT_MAIN = resolve(import.meta.dir, "../../main.ts");

describe("Top 10 CLI gates (G2, G7, G8)", () => {
  test("defaultMeshBridgeNodeName derives a gateway-valid sanitized hostname bounded to 64 chars", () => {
    expect(defaultMeshBridgeNodeName("Arts-Mini.local")).toBe("arts-mini");
    expect(defaultMeshBridgeNodeName("MacBook Pro (2).local")).toBe("macbook-pro-2");
    expect(defaultMeshBridgeNodeName("   ")).toBe("default");
    expect(defaultMeshBridgeNodeName("---weird.local")).toBe("weird");

    const fqdnA = `${"a".repeat(60)}.example.org`;
    const fqdnB = `${"a".repeat(60)}.other.org`;
    const nodeA = defaultMeshBridgeNodeName(fqdnA);
    const nodeB = defaultMeshBridgeNodeName(fqdnB);
    expect(nodeA.length).toBeLessThanOrEqual(64);
    expect(nodeA).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
    expect(nodeB.length).toBeLessThanOrEqual(64);
    expect(nodeB).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
    expect(nodeA).not.toBe(nodeB);
  });

  test("top-level `scout logout` dispatches through main.ts without falling through to `scout auth --all`", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-logout-dispatch-"));
    try {
      // Stub `security` and `secret-tool` on PATH so this test never touches the real OS keychain.
      const binDir = join(root, "bin");
      const shimLog = join(root, "keychain-calls.log");
      mkdirSync(binDir, { recursive: true });
      const shimScript = `#!/bin/sh\necho "$0 $*" >> ${JSON.stringify(shimLog)}\nexit 44\n`;
      writeFileSync(join(binDir, "security"), shimScript, { mode: 0o755 });
      writeFileSync(join(binDir, "secret-tool"), shimScript, { mode: 0o755 });

      const proc = Bun.spawn(["bun", SCOUT_MAIN, "logout", "--all"], {
        env: {
          ...process.env,
          HOME: root,
          OPENSCOUT_SUPPORT_DIRECTORY: join(root, "state"),
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const combined = `${stdout}\n${stderr}`;
      expect(status).toBe(0);
      expect(combined).not.toContain("unknown subcommand");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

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

  test("CLI mesh bridge stops permanently on terminal 4001, 4003, and HTTP 401 without retrying", async () => {
    for (const code of [4001, 4003, 401] as const) {
      let attempts = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request, srv) {
          if (new URL(request.url).pathname === "/bridge") {
            // After a 401 the bridge reads the reason with a plain GET; only an upgrade is a connection attempt.
            if (request.headers.get("upgrade") === "websocket") attempts += 1;
            if (code !== 401 && srv.upgrade(request)) return undefined;
            return new Response("unauthorized", { status: 401 });
          }
          return new Response("ok");
        },
        websocket: {
          open(ws) {
            ws.close(code, "terminal");
          },
          message() {},
        },
      });
      try {
        const bridge = await startScoutMeshMcpBridge({
          relayUrl: server.url.href,
          env: { OPENSCOUT_BROKER_URL: server.url.origin },
          token: "fixture",
          toolNames: [],
          senderId: "test",
          currentDirectory: tmpdir(),
        });
        await Bun.sleep(1600);
        expect(attempts).toBe(1);
        await bridge.close();
      } finally {
        server.stop(true);
      }
    }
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
            return { status: 0, stdout: "scout stdio enabled /usr/local/bin/scout mcp --profile lean\n", stderr: "" };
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

  test("scout uninstall refuses non-Scout loopback URLs, non-Scout agy entries, and mutated configs", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-uninstall-safety-"));
    try {
      mkdirSync(join(root, ".cursor"), { recursive: true });
      const cursorFile = join(root, ".cursor", "mcp.json");
      const saveCursor = (scout: Record<string, unknown>) =>
        writeFileSync(cursorFile, JSON.stringify({ mcpServers: { scout } }));

      let agyRemoveCalls = 0;
      const makeDeps = (): UninstallDependencies => ({
        env: { HOME: root, OPENSCOUT_SUPPORT_DIRECTORY: join(root, "state") },
        home: root,
        platform: "linux",
        findExecutable: (name) => (name === "agy" ? "agy" : null),
        run: (_cmd, args) => {
          if (args[0] === "mcp" && args[1] === "remove") {
            agyRemoveCalls += 1;
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: "scout stdio /bin/other serve\n", stderr: "" };
        },
        uninstallService: async () => undefined,
        removeClaudeHooks: async () => ({ outcome: "absent" }),
        logoutCredentials: async () => ({ removed: false, detail: "none" }),
        scriptPath: "",
        appCandidates: [],
        sleep: () => undefined,
      });

      // 1. Arbitrary localhost:/mcp URL and non-Scout `agy mcp list` entry must NOT be removed.
      saveCursor({ url: "http://localhost:8721/mcp" });
      const firstSteps = buildUninstallPlan(makeDeps(), { deleteData: false }).steps;
      const agyStep = firstSteps.find((s) => s.id === "integration:mcp:antigravity");
      const loopbackCursorStep = firstSteps.find((s) => s.id === "integration:mcp:cursor");
      expect(agyStep?.state).toBe("skipped");
      expect(agyStep?.run).toBeUndefined();
      expect(loopbackCursorStep?.state).toBe("skipped");
      expect(loopbackCursorStep?.run).toBeUndefined();
      expect(agyRemoveCalls).toBe(0);

      // 2. If config changes from Scout to another launcher after preview, run() must skip removal.
      saveCursor({ command: "scout", args: ["mcp"] });
      const cursorStep = buildUninstallPlan(makeDeps(), { deleteData: false }).steps.find(
        (s) => s.id === "integration:mcp:cursor",
      );
      if (!cursorStep?.run) throw new Error("Expected Cursor uninstall step");
      saveCursor({ command: "other", args: ["serve"] });
      const outcome = await cursorStep.run();
      expect(outcome.status).toBe("skipped");
      const preserved = JSON.parse(readFileSync(cursorFile, "utf8")) as {
        mcpServers: { scout?: { command?: string } };
      };
      expect(preserved.mcpServers.scout?.command).toBe("other");
      // 3. A foreign binary passing a project path ending in `scout` before `mcp` must NOT match.
      expect(looksLikeScoutMcpEntry("Command: /bin/other\nArgs: --project /tmp/g8-check/scout mcp --profile lean")).toBe(false);
      expect(looksLikeScoutMcpEntry("Command: node\nArgs: run scout mcp")).toBe(false);
      expect(looksLikeScoutMcpEntry("Command: tsx\nArgs: run scout mcp")).toBe(false);
      expect(looksLikeScoutMcpEntry("Command: bun\nArgs: run /usr/local/bin/scout.mjs mcp --profile lean")).toBe(true);
      expect(looksLikeScoutMcpEntry("Command: /usr/local/bin/bun\nArgs: /usr/local/bin/scout.mjs mcp --profile lean")).toBe(true);
      const foreignAgyDeps: UninstallDependencies = {
        ...makeDeps(),
        run: () => ({ status: 0, stdout: "scout stdio enabled /bin/other --project /tmp/g8-check/scout mcp --profile lean\n", stderr: "" }),
      };
      const foreignAgyStep = buildUninstallPlan(foreignAgyDeps, { deleteData: false }).steps.find(
        (s) => s.id === "integration:mcp:antigravity",
      );
      expect(foreignAgyStep?.state).toBe("skipped");
      expect(foreignAgyStep?.run).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

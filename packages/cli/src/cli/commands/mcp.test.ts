import { required } from "../errors.ts";
import { expect, test } from "bun:test";
import { SCOUT_MCP_LOCAL_DEFAULT_TOOLS } from "@openscout/protocol";
import { createScoutCommandContext } from "../context.ts";
import { parseMcpInstallCommandOptions } from "./mcp-install.ts";
import {
  parseMcpCommandOptions,
  parseMcpDescribeCommandOptions,
  parseMcpServeCommandOptions,
  renderMcpCommandHelp,
  runMcpCommand,
} from "./mcp.ts";

test("help distinguishes the default coordination tools from opt-in groups", () => {
  const help = renderMcpCommandHelp();
  for (const name of SCOUT_MCP_LOCAL_DEFAULT_TOOLS) expect(help).toContain(name);
  for (const flag of ["--profile full", "--profile git,work", "OPENSCOUT_MCP_PROFILE", "--notifications", "scout mcp describe"]) expect(help).toContain(flag);
});

test("scout mcp describe resolves flag/env/default profiles without starting a server", async () => {
  const defaultOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: {}, outputMode: "json", stdout: line => defaultOut.push(line) }),
    ["describe"],
  );
  const defaultParsed = JSON.parse(defaultOut.join("\n"));
  expect(defaultParsed).toMatchObject({ profile: "default", source: "default" });
  expect(defaultParsed.toolCount).toBe(defaultParsed.tools.length);
  expect(defaultParsed.baseProfiles.map((p: { name: string }) => p.name)).toEqual(["default", "coordination", "lean", "codex", "computer", "full"]);

  const composedOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({
      env: { OPENSCOUT_MCP_PROFILE: "full" },
      outputMode: "json",
      stdout: line => composedOut.push(line),
    }),
    ["describe", "--profile=coordination,query"],
  );
  const composed = JSON.parse(composedOut.join("\n"));
  expect(composed).toMatchObject({ profile: "coordination,query", source: "flag" });
  expect(composed.tools).toContain("query");
  expect(composed.tools).toContain("ask");
  expect(composed.tools).not.toContain("scua_screenshot");
  expect(composed.groups.find((g: { name: string }) => g.name === "query")?.included).toBe(true);
  expect(composed.groups.find((g: { name: string }) => g.name === "git")?.included).toBe(false);

  const plainOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: { OPENSCOUT_MCP_PROFILE: "computer" }, outputMode: "plain", stdout: line => plainOut.push(line) }),
    ["describe"],
  );
  expect(plainOut.join("\n")).toContain("MCP profile: computer (source: env; transport: stdio;");
  expect(plainOut.join("\n")).toContain("Base profiles (stdio):");
  expect(plainOut.join("\n")).toContain("Optional groups");

  // Shared HTTP transport omits stdio-only board viewer tools; deprecated invocations_ask reflects env flag.
  const fullStdioOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: {}, outputMode: "json", stdout: line => fullStdioOut.push(line) }),
    ["describe", "--profile=full"],
  );
  const fullStdio = JSON.parse(fullStdioOut.join("\n"));

  const fullSharedOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: {}, outputMode: "json", stdout: line => fullSharedOut.push(line) }),
    ["describe", "--profile=full", "--shared"],
  );
  const fullShared = JSON.parse(fullSharedOut.join("\n"));
  expect(fullShared.transport).toBe("shared");
  expect(fullShared.toolCount).toBe(fullStdio.toolCount - 20);
  expect(fullShared.groups.find((g: { name: string }) => g.name === "board")).toMatchObject({
    included: false,
    availableOnTransport: false,
  });

  const legacyOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({
      env: { OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK: "1" },
      outputMode: "json",
      stdout: line => legacyOut.push(line),
    }),
    ["describe", "--profile=full"],
  );
  const legacy = JSON.parse(legacyOut.join("\n"));
  expect(legacy.tools).toContain("invocations_ask");
  expect(legacy.toolCount).toBe(fullStdio.toolCount + 1);

  const sharedZeroOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: {}, outputMode: "plain", stdout: line => sharedZeroOut.push(line) }),
    ["describe", "--profile=coordination,query", "--shared"],
  );
  expect(sharedZeroOut.join("\n")).toContain("same tool count on stdio and shared HTTP");

  const sharedFullOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: {}, outputMode: "plain", stdout: line => sharedFullOut.push(line) }),
    ["describe", "--profile=full", "--shared"],
  );
  expect(sharedFullOut.join("\n")).toContain("shared HTTP omits 20 stdio-only board viewer tools");

  const helpOut: string[] = [];
  await runMcpCommand(
    createScoutCommandContext({ env: {}, outputMode: "plain", stdout: line => helpOut.push(line) }),
    ["describe", "--help"],
  );
  expect(helpOut.join("\n")).toContain("Usage: scout mcp describe");

  expect(() => parseMcpDescribeCommandOptions(["extra"], {})).toThrow(/Unexpected argument/);
  expect(() => parseMcpDescribeCommandOptions(["--profile=bogus"], {})).toThrow(/Invalid MCP profile/);
});

test("stdio and serve preserve transport options alongside a profile", () => {
  expect(parseMcpCommandOptions(["--context-root", "/tmp/project", "--notifications", "--profile=work"], "/tmp/default", {}))
    .toMatchObject({ currentDirectory: "/tmp/project", enableNotifications: true, profile: { name: "work" } });
  expect(parseMcpCommandOptions([], "/tmp/default", {}))
    .toMatchObject({ currentDirectory: "/tmp/default", enableNotifications: false });
  expect(parseMcpServeCommandOptions(["--port", "8020", "--idle-timeout", "3", "--profile", "git", "--notifications"], {}))
    .toMatchObject({ host: "127.0.0.1", port: 8020, idleTimeoutMs: 3000, notifications: true, profile: { name: "git" } });
  expect(() => parseMcpServeCommandOptions(["--host", "0.0.0.0"], {})).toThrow("loopback");
});

test.each([
  ["stdio", (args: string[], env: NodeJS.ProcessEnv) => parseMcpCommandOptions(args, "/tmp", env)],
  ["serve", parseMcpServeCommandOptions],
  ["install", (args: string[], env: NodeJS.ProcessEnv) => parseMcpInstallCommandOptions(["--host", "codex", ...args], env)],
] as const)("%s: flag replaces env; invalid selections fail before startup or install", (_, parse) => {
  const env = { OPENSCOUT_MCP_PROFILE: "full" };
  expect(parse([], env).profile?.name).toBe("full");
  expect(parse(["--profile=default"], env).profile?.includes("diff_read")).toBe(false);
  const profile = required(parse(["--profile", "work,git"], env).profile, "parse");
  expect(profile.name).toBe("git,work");
  expect(["ask", "work_move", "diff_read"].every(profile.includes)).toBe(true);
  expect(profile.includes("session_rename")).toBe(false);
  for (const args of [["--profile"], ["--profile=__proto__"], ["--profile=git,"], ["--profile=full,git"]]) {
    expect(() => parse(args, env)).toThrow();
  }
  expect(() => parse([], { OPENSCOUT_MCP_PROFILE: "typo" })).toThrow("Invalid MCP profile");
});

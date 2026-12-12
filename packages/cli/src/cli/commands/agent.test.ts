import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createScoutCommandContext } from "../context.ts";
import { scoutCommandHelp } from "../command-help.ts";
import { scoutCompletionCandidates } from "../completion.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import { loadScoutCommandHandler } from "./index.ts";
import { runAgentCommand } from "./agent.ts";
import { runComputerCommand } from "./computer.ts";
import { runWorktreeCommand } from "./worktree.ts";

const MAIN_ENTRY = fileURLToPath(new URL("../../main.ts", import.meta.url));

function captureContext(outputMode: "plain" | "json" = "plain") {
  const chunks: string[] = [];
  const ctx = createScoutCommandContext({
    outputMode,
    stdout: (line) => { chunks.push(line); },
  });
  return { ctx, output: () => chunks.join("\n") };
}

describe("Tier-2 noun consolidation (agent, worktree, computer)", () => {
  test("scout agent delegates start/stop/list/restart/card and guards restart --all", async () => {
    const seen: Array<[string, string[]]> = [];
    const deps = {
      up: async (_ctx: unknown, args: string[]) => { seen.push(["up", args]); },
      down: async (_ctx: unknown, args: string[]) => { seen.push(["down", args]); },
      ps: async (_ctx: unknown, args: string[]) => { seen.push(["ps", args]); },
      restart: async (_ctx: unknown, args: string[]) => { seen.push(["restart", args]); },
      card: async (_ctx: unknown, args: string[]) => { seen.push(["card", args]); },
    };

    const helpCap = captureContext();
    await runAgentCommand(helpCap.ctx, [], deps);
    expect(helpCap.output()).toContain("scout agent start");
    expect(helpCap.output()).toContain("scout agent restart --all");

    const { ctx } = captureContext();
    await runAgentCommand(ctx, ["start", "vox", "--harness", "codex"], deps);
    await runAgentCommand(ctx, ["up", "hudson"], deps);
    await runAgentCommand(ctx, ["stop", "vox"], deps);
    await runAgentCommand(ctx, ["down", "--all"], deps);
    await runAgentCommand(ctx, ["list", "--context-root", "/tmp/proj"], deps);
    await runAgentCommand(ctx, ["ps"], deps);
    await runAgentCommand(ctx, ["restart", "--all", "--dry-run"], deps);
    await runAgentCommand(ctx, ["card", "create", "--name", "reviewer"], deps);

    expect(seen).toEqual([
      ["up", ["vox", "--harness", "codex"]],
      ["up", ["hudson"]],
      ["down", ["vox"]],
      ["down", ["--all"]],
      ["ps", ["--context-root", "/tmp/proj"]],
      ["ps", []],
      ["restart", ["--dry-run"]],
      ["card", ["create", "--name", "reviewer"]],
    ]);

    // Restart without --all (or with --all only after --) must fail closed.
    await expect(runAgentCommand(ctx, ["restart"], deps)).rejects.toThrow(/requires --all/);
    await expect(runAgentCommand(ctx, ["restart", "--", "--all"], deps)).rejects.toThrow(/requires --all/);
    await expect(runAgentCommand(ctx, ["stop"], deps)).rejects.toThrow(/usage: scout agent stop/);
    await expect(runAgentCommand(ctx, ["bogus"], deps)).rejects.toThrow(/unknown agent subcommand/);

    // Subcommand --help prints usage without invoking handlers.
    const subHelpCap = captureContext();
    const before = seen.length;
    await runAgentCommand(subHelpCap.ctx, ["stop", "--help"], deps);
    await runAgentCommand(subHelpCap.ctx, ["list", "-h"], deps);
    await runAgentCommand(subHelpCap.ctx, ["restart", "--help"], deps);
    expect(seen.length).toBe(before);
    expect(subHelpCap.output()).toContain("scout agent stop");
    expect(subHelpCap.output()).toContain("scout agent list");
    expect(subHelpCap.output()).toContain("scout agent restart --all");
  });

  test("scout computer delegates browser and wm without creating a computer client", async () => {
    const seen: Array<[string, string[]]> = [];
    const { ctx } = captureContext();
    const failCreateClient = () => {
      throw new Error("should not create computer client for browser/wm delegation");
    };
    await runComputerCommand(ctx, ["browser", "tabs", "--json"], undefined, failCreateClient, {
      browser: async (_c, args) => { seen.push(["browser", args]); },
      wm: async (_c, args) => { seen.push(["wm", args]); },
    });
    await runComputerCommand(ctx, ["wm", "list"], undefined, failCreateClient, {
      browser: async (_c, args) => { seen.push(["browser", args]); },
      wm: async (_c, args) => { seen.push(["wm", args]); },
    });
    expect(seen).toEqual([
      ["browser", ["tabs", "--json"]],
      ["wm", ["list"]],
    ]);
  });

  test("scout worktree delegates status, retire, and bare invocation to runtime worktrees handler", async () => {
    const seen: string[][] = [];
    const { ctx } = captureContext();
    const deps = {
      worktrees: async (_c: unknown, args: string[]) => { seen.push(args); },
    };
    await runWorktreeCommand(ctx, ["status", "--json"], deps);
    await runWorktreeCommand(ctx, ["retire", "--dry-run"], deps);
    await runWorktreeCommand(ctx, [], deps);
    expect(seen).toEqual([
      ["status", "--json"],
      ["retire", "--dry-run"],
      [],
    ]);
  });

  test("superseded top-level verbs remain callable hidden aliases dispatched to their own handlers", async () => {
    const aliases = [
      { name: "up", helpMatch: /scout up/i },
      { name: "down", helpMatch: /scout down/i },
      { name: "ps", helpMatch: /scout ps/i },
      { name: "restart", helpMatch: /scout restart/i },
      { name: "card", helpMatch: /scout card/i },
      { name: "worktrees", helpMatch: /scout worktrees/i },
      { name: "browser", helpMatch: /scout browser/i },
      { name: "wm", helpMatch: /scout wm/i },
    ];
    await Promise.all(aliases.map(async ({ name, helpMatch }) => {
      const reg = findScoutCommandRegistration(name);
      expect(reg?.hidden, name).toBe(true);
      expect(reg?.canonicalName, name).toBeUndefined();
      expect(typeof await loadScoutCommandHandler(name as never)).toBe("function");
      const help = scoutCommandHelp([name], "test");
      expect(help.provider).toBe("builtin");

      // Real end-to-end CLI dispatch (`src/main.ts`) must invoke the alias's own handler, NOT the parent Tier-2 noun.
      const child = Bun.spawn([process.execPath, MAIN_ENTRY, name, "--help"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ name, code, stderr }).toEqual({ name, code: 0, stderr: "" });
      expect(stdout, name).toMatch(helpMatch);
    }));

    // Real agent restart handler must respect `--` separator and NOT render help for `-- --help`.
    const sepCap = captureContext();
    await expect(runAgentCommand(sepCap.ctx, ["restart", "--all", "--", "--help"])).rejects.toThrow();
    expect(sepCap.output()).toBe("");

    // Declarative grammar includes A2A ask flags, address approvals/invite, computer drive actions, and isolated mcp describe flags.
    const askHelp = scoutCommandHelp(["ask"], "test");
    expect((askHelp.flags ?? []).map(f => f.name)).toEqual(expect.arrayContaining(["--a2a-token", "--a2a-issuer"]));
    const addrHelp = scoutCommandHelp(["address"], "test");
    expect(Object.keys(addrHelp.subcommands ?? {})).toEqual(expect.arrayContaining(["approvals", "approve", "deny", "invite"]));
    const mcpHelp = scoutCommandHelp(["mcp"], "test");
    expect(Object.keys(mcpHelp.subcommands ?? {})).toEqual(expect.arrayContaining(["describe", "install", "serve"]));

    const driveCompletions = await scoutCompletionCandidates(["computer", "drive", ""], 2, {});
    expect(driveCompletions).toEqual(expect.arrayContaining(["begin", "note", "release", "status"]));
    const mcpDescribeFlags = await scoutCompletionCandidates(["mcp", "describe", "--"], 2, {});
    expect(mcpDescribeFlags).toContain("--profile");
    expect(mcpDescribeFlags).toContain("--shared");
    expect(mcpDescribeFlags).not.toContain("--notifications");
    expect(mcpDescribeFlags).not.toContain("--context-root");
  });
});

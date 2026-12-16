#!/usr/bin/env bun
// scout dev: the agent development loop in a workspace, shipped as a Scout CLI
// extension.
//
// worktree list|gc|status|retire cover the agent worktrees that Scout makes
// under <project>/.scout-worktrees/ (they replace the removed built-in
// `scout worktree` verb, with the same flags and output). worktree
// new|ls|path|rm|park|sweep, winddown and workspace cover a workspace of
// checkouts configured by scout-dev.conf; they run the embedded workspace.sh.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";

import workspaceScript from "./workspace.sh" with { type: "text" };
import manifest from "../package.json";
import { gcAgentWorktrees, listAgentWorktrees, renderAgentWorktrees } from "./agent-worktrees.ts";
import { liveSessionPaths, renderRetirementReport, renderRetirementStatus, retirementStatus, retirementSweep } from "./runtime.ts";

export const VERSION: string = manifest.version;

export const HELP = `Usage:
  scout dev worktree new <repo> <branch> [<base>]   create, reuse or resume a workspace worktree; prints its path
  scout dev worktree ls [<repo>]                    list workspace worktrees with state and idle days
  scout dev worktree path <repo> <branch>           print where a workspace worktree lives
  scout dev worktree rm <repo> <branch>             remove a clean worktree; drop the branch if merged
  scout dev worktree park [<worktree>] [--message <subject>] [--no-push]
  scout dev worktree sweep [--older-than <days>] [--repo <checkout>]... [--apply] [--no-fetch] [--offline] [--json]

  scout dev worktree list [--project <path>] [--base <ref>] [--json]
  scout dev worktree gc [--project <path>] [--base <ref>] [--dry-run] [--json]
  scout dev worktree status [--json]
  scout dev worktree retire [--dry-run] [--project <path>]... [--json]

  scout dev winddown [--older-than <days>] [--ask] [--apply] [--no-fetch] [--offline]
  scout dev workspace [--apply]

Workspace worktrees (new … sweep) live in <worktrees>/<repo>/<branch>, as set by
scout-dev.conf at the workspace root. sweep, winddown and workspace change
nothing without --apply.

Agent worktrees (list … retire) are the folders under <project>/.scout-worktrees/
that Scout makes for sessions asked to run in a new worktree.
  list    Inspect them (base: origin/main, main, HEAD).
  gc      Remove clean, merged, unlocked ones with no active local session
          (--dry-run previews). Deletes merged scout/* branches with git branch -d.
  status  The runtime's retirement setting, and what its last sweep retired.
  retire  Run one runtime sweep now (--dry-run previews; --project limits it).

winddown  Ask the owners of active sessions in workspace worktrees to park,
          sweep, gc agent worktrees, and record the result in the notes file.
workspace Clone the repositories, link the native siblings, create the worktree
          root and write a starting AGENTS.md, as scout-dev.conf lists them.

Settings: scout config set worktree-retire on|off
          scout config set worktree-retire-idle-hours <hours>`;

class UsageError extends Error {}

function expandPath(cwd: string, value: string): string {
  return resolve(cwd, value.replace(/^~(?=$|\/)/, homedir()));
}

function wantsJson(flag: boolean): boolean {
  return flag || process.env.SCOUT_OUTPUT === "json";
}

async function activePaths(): Promise<Set<string>> {
  // Even offline, keep the worktree where this command is running.
  const paths = new Set([process.cwd()]);
  try {
    for (const path of await liveSessionPaths()) paths.add(path);
  } catch {
    console.error("Warning: Scout could not check active sessions. Verify that no agents are using these worktrees before removing them.");
  }
  return paths;
}

async function runListOrGc(command: "list" | "gc", flags: string[]): Promise<void> {
  let projectRoot = process.cwd();
  let projectSpecified = false;
  let baseRef: string | undefined;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i]!;
    if (arg === "--json") { json = true; continue; }
    if (arg === "--dry-run") {
      if (command !== "gc") throw new UsageError("--dry-run applies only to scout dev worktree gc.");
      dryRun = true;
      continue;
    }
    const equal = arg.indexOf("=");
    const flag = equal < 0 ? arg : arg.slice(0, equal);
    if (flag !== "--project" && flag !== "--base") throw new UsageError(`Unknown worktree option: ${arg}`);
    const value = equal < 0 ? flags[++i] : arg.slice(equal + 1);
    if (!value?.trim() || value.startsWith("-") || value.includes("\0")) {
      throw new UsageError(`${flag} requires a non-empty ${flag === "--base" ? "Git ref" : "path"} that does not start with '-'.`);
    }
    if (flag === "--project") {
      if (projectSpecified) throw new UsageError("--project may appear only once.");
      projectRoot = expandPath(process.cwd(), value);
      projectSpecified = true;
    } else {
      if (baseRef !== undefined) throw new UsageError("--base may appear only once.");
      baseRef = value;
    }
  }
  const input = { baseRef, activePaths: await activePaths() };
  const report = command === "gc"
    ? await gcAgentWorktrees(projectRoot, { ...input, dryRun })
    : await listAgentWorktrees(projectRoot, input);
  console.log(wantsJson(json) ? JSON.stringify(report, null, 2) : renderAgentWorktrees(report));
}

async function runStatusOrRetire(command: "status" | "retire", flags: string[]): Promise<void> {
  let dryRun = false;
  let json = false;
  const projects: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i]!;
    if (arg === "--json") { json = true; continue; }
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (arg === "--project" || arg.startsWith("--project=")) {
      const value = arg === "--project" ? flags[++i] : arg.slice("--project=".length);
      if (!value?.trim() || (arg === "--project" && value.startsWith("-"))) throw new UsageError("--project needs a folder");
      projects.push(expandPath(process.cwd(), value));
      continue;
    }
    throw new UsageError(arg.startsWith("-") ? `Unknown worktree option: ${arg}` : `scout dev worktree ${command} takes no argument: ${arg}`);
  }
  if (command === "status") {
    if (dryRun || projects.length) throw new UsageError("--dry-run and --project go with scout dev worktree retire");
    const status = await retirementStatus();
    console.log(wantsJson(json) ? JSON.stringify(status, null, 2) : renderRetirementStatus(status));
    return;
  }
  const report = await retirementSweep(dryRun, projects);
  console.log(wantsJson(json) ? JSON.stringify(report, null, 2) : renderRetirementReport(report));
}

function runWorkspaceScript(args: string[]): Promise<number> {
  return new Promise((done, fail) => {
    const child = spawn("bash", ["-c", workspaceScript, "scout-dev", ...args], {
      stdio: "inherit",
      env: {
        ...process.env,
        // winddown runs this extension's gc, and the in-use check must not
        // count this command's own processes as holding a worktree.
        SCOUT_DEV_SELF: process.argv[1] ?? "scout-dev",
        SCOUT_DEV_CALLERS: `${process.pid} ${process.ppid}`,
      },
    });
    child.on("error", fail);
    child.on("exit", (code, signal) => done(code ?? (signal ? 128 : 1)));
  });
}

const WORKSPACE_WORKTREE_COMMANDS = new Set(["new", "ls", "path", "rm", "park", "sweep"]);

async function runWorktree(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  // Bare `scout dev worktree` (or with only --json) shows the runtime status,
  // as the built-in `scout worktree` did.
  if (command === undefined || (command === "--json" && rest.length === 0)) {
    await runStatusOrRetire("status", command ? [command] : []);
    return 0;
  }
  if (command === "list" || command === "gc") { await runListOrGc(command, rest); return 0; }
  if (command === "status" || command === "retire") { await runStatusOrRetire(command, rest); return 0; }
  if (WORKSPACE_WORKTREE_COMMANDS.has(command)) return runWorkspaceScript(args);
  throw new UsageError(`Unknown worktree command: ${command}. See scout dev --help.`);
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === "help" || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (command === "--version" || command === "version") {
    console.log(`scout dev ${VERSION}`);
    return 0;
  }
  if (command === "worktree") return runWorktree(rest);
  if (command === "winddown" || command === "workspace") return runWorkspaceScript(args);
  throw new UsageError(`Unknown dev command: ${command}. See scout dev --help.`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    code => process.exit(code),
    error => {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(error instanceof UsageError ? 2 : 1);
    },
  );
}

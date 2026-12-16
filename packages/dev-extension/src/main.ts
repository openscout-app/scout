#!/usr/bin/env bun
// scout dev: the agent development loop in a workspace, shipped as a Scout CLI
// extension. worktree new|ls|path|rm|park|sweep, winddown and workspace serve
// a workspace of checkouts configured by scout-dev.conf; they run the embedded
// workspace.sh. Agent worktrees under <project>/.scout-worktrees/ stay with
// the built-in scout worktree list|gc|status|retire.
import { spawn } from "node:child_process";

import workspaceScript from "./workspace.sh" with { type: "text" };
import manifest from "../package.json";

export const VERSION: string = manifest.version;

export const HELP = `Usage:
  scout dev worktree new <repo> <branch> [<base>]   create, reuse or resume a workspace worktree; prints its path
  scout dev worktree ls [<repo>]                    list workspace worktrees with state and idle days
  scout dev worktree path <repo> <branch>           print where a workspace worktree lives
  scout dev worktree rm <repo> <branch>             remove a clean worktree; drop the branch if merged
  scout dev worktree park [<worktree>] [--message <subject>] [--no-push]
  scout dev worktree sweep [--older-than <days>] [--repo <checkout>]... [--apply] [--no-fetch] [--offline] [--json]
  scout dev winddown [--older-than <days>] [--ask] [--apply] [--no-fetch] [--offline]
  scout dev workspace [--apply]

Workspace worktrees live in <worktrees>/<repo>/<branch>, as set by scout-dev.conf
at the workspace root. sweep, winddown and workspace change nothing without
--apply.

winddown  Ask the owners of active sessions in workspace worktrees to park,
          sweep, run scout worktree gc on agent worktrees, and record the
          result in the notes file.
workspace Clone the repositories, link the native siblings, create the worktree
          root and write a starting AGENTS.md, as scout-dev.conf lists them.

Agent worktrees (<project>/.scout-worktrees/) are the built-in
scout worktree list|gc|status|retire; see scout worktree --help.`;

class UsageError extends Error {}

function runWorkspaceScript(args: string[]): Promise<number> {
  return new Promise((done, fail) => {
    const child = spawn("bash", ["-c", workspaceScript, "scout-dev", ...args], {
      stdio: "inherit",
      env: {
        ...process.env,
        // The in-use check must not count this command's own processes as
        // holding a worktree.
        SCOUT_DEV_CALLERS: `${process.pid} ${process.ppid}`,
      },
    });
    child.on("error", fail);
    child.on("exit", (code, signal) => done(code ?? (signal ? 128 : 1)));
  });
}

const WORKTREE_COMMANDS = new Set(["new", "ls", "path", "rm", "park", "sweep"]);
const AGENT_WORKTREE_COMMANDS = new Set(["list", "gc", "status", "retire"]);

async function runWorktree(args: string[]): Promise<number> {
  const [command] = args;
  if (command !== undefined && WORKTREE_COMMANDS.has(command)) return runWorkspaceScript(args);
  if (command !== undefined && AGENT_WORKTREE_COMMANDS.has(command)) {
    throw new UsageError(`Agent worktrees are built in: run scout worktree ${args.join(" ")}.`);
  }
  throw new UsageError(`Use scout dev worktree new|ls|path|rm|park|sweep. See scout dev --help.`);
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

import { isAbsolute, normalize } from "node:path";

import { ProbeCommandError, execSystemFile } from "./system-probes/exec.js";

/** Read or change the repository at `cwd` without lock files, prompts or a fetch. */
export function worktreeGit(
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; maxStdoutBytes?: number; env?: Record<string, string> } = {},
) {
  // A caller such as a Git hook can inherit GIT_DIR or GIT_INDEX_FILE.
  // Always inspect and change the repository at cwd, not the inherited one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execSystemFile("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", ...options.env },
    timeoutMs: options.timeoutMs ?? 30_000,
    ...(options.maxStdoutBytes ? { maxStdoutBytes: options.maxStdoutBytes } : {}),
  });
}

export function worktreeGitError(error: unknown): string {
  if (error instanceof ProbeCommandError && error.stderr?.trim()) return error.stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

export type RegisteredWorktree = {
  path: string;
  head: string;
  /** Short branch name. Null when HEAD is detached. */
  branch: string | null;
  locked: boolean;
  /** Its folder is gone. */
  prunable: boolean;
};

/** The linked worktrees of the repository at `cwd`, without its main checkout. */
export async function registeredWorktrees(cwd: string): Promise<RegisteredWorktree[]> {
  const { stdout } = await worktreeGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  // Git puts the main checkout (or bare repository) first. Do not consider
  // it, even if a linked checkout is passed as the project root.
  return stdout.split("\0\0").slice(1).flatMap(record => {
    const fields = record.split("\0");
    const path = fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length);
    const head = fields.find(field => field.startsWith("HEAD "))?.slice("HEAD ".length);
    if (!path || !head || !isAbsolute(path)) return [];
    const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null;
    return [{
      path: normalize(path), head, branch,
      locked: fields.some(field => field === "locked" || field.startsWith("locked ")),
      prunable: fields.some(field => field === "prunable" || field.startsWith("prunable ")),
    }];
  });
}

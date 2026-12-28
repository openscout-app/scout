import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Interactive Claude Code stops on a "Quick safety check / Yes, I trust this
 * folder" dialog the first time it opens a folder. A tmux-hosted session never
 * gets past it, so callers that can pick a transport use this to route
 * untrusted folders to the headless `--print` transport, which has no dialog.
 *
 * A folder is trusted when it, or an ancestor, has `hasTrustDialogAccepted: true`
 * under `projects` in `.claude.json`. Claude Code 2.1.358 asks per repository:
 * a trusted folder above a git repository does not cover it, and a linked
 * worktree is asked about under its main checkout. When the two disagree, the
 * safe answer is "not trusted", which starts the session without a dialog.
 */
export function claudeConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return configDir ? join(configDir, ".claude.json") : join(homedir(), ".claude.json");
}

/** The git checkout that holds `folder`, and the main checkout when that one is a linked worktree. */
function gitCheckout(folder: string): { root: string; main: string } | null {
  for (let current = folder; ; current = dirname(current)) {
    const marker = join(current, ".git");
    if (existsSync(marker)) {
      try {
        const gitDir = resolve(current, readFileSync(marker, "utf8").replace(/^gitdir:\s*/, "").trim());
        const common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
        if (basename(common) === ".git") return { root: current, main: dirname(common) };
      } catch {
        // A `.git` directory, or a submodule: the checkout is its own main.
      }
      return { root: current, main: current };
    }
    if (dirname(current) === current) return null;
  }
}

export function isClaudeFolderTrusted(
  folder: string,
  options: { configPath?: string; readConfig?: (path: string) => string } = {},
): boolean {
  const configPath = options.configPath ?? claudeConfigFilePath();
  let projects: Record<string, { hasTrustDialogAccepted?: unknown } | undefined>;
  try {
    const raw = (options.readConfig ?? ((path) => readFileSync(path, "utf8")))(configPath);
    const parsed = JSON.parse(raw) as { projects?: unknown };
    if (!parsed.projects || typeof parsed.projects !== "object") return false;
    projects = parsed.projects as typeof projects;
  } catch {
    return false;
  }

  const candidates = new Set<string>([resolve(folder)]);
  try {
    candidates.add(realpathSync(folder));
  } catch {
    // A folder that does not exist yet is judged by its spelled path alone.
  }
  for (const start of candidates) {
    const checkout = gitCheckout(start);
    if (checkout && projects[checkout.main]?.hasTrustDialogAccepted === true) return true;
    let current = start;
    while (true) {
      if (projects[current]?.hasTrustDialogAccepted === true) return true;
      const parent = dirname(current);
      if (parent === current || current === checkout?.root) break;
      current = parent;
    }
  }
  return false;
}

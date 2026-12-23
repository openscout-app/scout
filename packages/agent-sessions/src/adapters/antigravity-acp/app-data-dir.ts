// Resolve which Antigravity app data directory under `~/.gemini` owns a saved
// conversation (`antigravity-cli`, `antigravity` desktop app, or `antigravity-ide`)
// so `agy acp --stdio` passes `--app-data-dir` when resuming non-CLI sessions
// and `turn-outcome.ts` reads the matching SQLite log.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Default app data dir `agy acp` uses when `--app-data-dir` is omitted. */
export const DEFAULT_ANTIGRAVITY_APP_DATA_DIR = "antigravity-cli";

/** Known Antigravity app data dirs under `~/.gemini`. */
export const ANTIGRAVITY_APP_DATA_DIRS = [
  "antigravity-cli",
  "antigravity",
  "antigravity-ide",
] as const;

const NATIVE_SESSION_ID = /^[\w-]+$/;
const SAFE_APP_DATA_DIR = /^[a-z0-9][a-z0-9._-]*$/i;

/** Whether `value` is a safe single-segment Antigravity app data directory name. */
export function isValidAntigravityAppDataDir(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== "." && trimmed !== ".." && SAFE_APP_DATA_DIR.test(trimmed);
}

/** Extract an explicit `--app-data-dir` / `--app_data_dir` flag value from CLI args, if valid. */
export function antigravityAppDataDirFromArgs(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--app-data-dir" || arg === "--app_data_dir") {
      const next = args[index + 1];
      return isValidAntigravityAppDataDir(next) ? next.trim() : null;
    }
    for (const prefix of ["--app-data-dir=", "--app_data_dir="]) {
      if (arg.startsWith(prefix)) {
        const value = arg.slice(prefix.length);
        return isValidAntigravityAppDataDir(value) ? value.trim() : null;
      }
    }
  }
  return null;
}

function fileMtimeMs(path: string): number | null {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats?.isFile() ? stats.mtimeMs : null;
}

function dirMtimeMs(path: string): number | null {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats?.isDirectory() ? stats.mtimeMs : null;
}

/**
 * Find which Antigravity app data directory under `<home>/.gemini` owns
 * `nativeSessionId`. Prefers a conversation SQLite DB over a bare `brain/`
 * directory and picks the most recently modified match when multiple exist.
 */
export function resolveAntigravitySessionAppDataDir(
  nativeSessionId: string,
  home = homedir(),
): string | null {
  if (!NATIVE_SESSION_ID.test(nativeSessionId)) return null;

  let bestDb: { dir: string; mtimeMs: number } | null = null;
  let bestBrain: { dir: string; mtimeMs: number } | null = null;

  for (const dir of ANTIGRAVITY_APP_DATA_DIRS) {
    const root = join(home, ".gemini", dir);
    const dbPath = join(root, "conversations", `${nativeSessionId}.db`);
    const dbMtime = fileMtimeMs(dbPath);
    if (dbMtime !== null) {
      const walMtime = fileMtimeMs(`${dbPath}-wal`);
      const mtimeMs = walMtime !== null && walMtime > dbMtime ? walMtime : dbMtime;
      if (!bestDb || mtimeMs > bestDb.mtimeMs) bestDb = { dir, mtimeMs };
      continue;
    }
    const brainMtime = dirMtimeMs(join(root, "brain", nativeSessionId));
    if (brainMtime !== null && (!bestBrain || brainMtime > bestBrain.mtimeMs)) {
      bestBrain = { dir, mtimeMs: brainMtime };
    }
  }

  return bestDb?.dir ?? bestBrain?.dir ?? null;
}

/**
 * Build the `agy acp` argument list and resolved app data directory for an
 * Antigravity ACP adapter launch.
 */
export function resolveAntigravityAcpLaunch(options: {
  args?: readonly string[];
  sessionId?: string | null;
  appDataDir?: string | null;
  home?: string;
}): { args: string[]; appDataDir: string } {
  const explicitAppDataDir = isValidAntigravityAppDataDir(options.appDataDir)
    ? options.appDataDir.trim()
    : null;
  const sessionId = typeof options.sessionId === "string" ? options.sessionId.trim() : "";
  const detected = !explicitAppDataDir && sessionId
    ? resolveAntigravitySessionAppDataDir(sessionId, options.home)
    : null;

  if (options.args) {
    const args = [...options.args];
    const fromArgs = antigravityAppDataDirFromArgs(args);
    if (fromArgs) return { args, appDataDir: fromArgs };
    const appDataDir = explicitAppDataDir ?? detected ?? DEFAULT_ANTIGRAVITY_APP_DATA_DIR;
    if (explicitAppDataDir && explicitAppDataDir !== DEFAULT_ANTIGRAVITY_APP_DATA_DIR) {
      args.push("--app-data-dir", explicitAppDataDir);
    }
    return { args, appDataDir };
  }

  const appDataDir = explicitAppDataDir ?? detected ?? DEFAULT_ANTIGRAVITY_APP_DATA_DIR;
  const args = appDataDir === DEFAULT_ANTIGRAVITY_APP_DATA_DIR
    ? ["acp", "--stdio"]
    : ["acp", "--stdio", "--app-data-dir", appDataDir];
  return { args, appDataDir };
}

import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function antigravitySettingsFilePath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

/**
 * Whether Antigravity CLI has trusted `folder` or a folder above it. Antigravity
 * keeps trusted folders as absolute paths in `trustedWorkspaces`. An unreadable
 * or missing settings file means not trusted, so the caller avoids the dialog.
 */
export function isAntigravityFolderTrusted(
  folder: string,
  options: { settingsPath?: string; readSettings?: (path: string) => string } = {},
): boolean {
  let trusted: Set<string>;
  try {
    const raw = (options.readSettings ?? ((path) => readFileSync(path, "utf8")))(
      options.settingsPath ?? antigravitySettingsFilePath(),
    );
    const list = (JSON.parse(raw) as { trustedWorkspaces?: unknown }).trustedWorkspaces;
    if (!Array.isArray(list)) return false;
    trusted = new Set(list.filter((entry): entry is string => typeof entry === "string").map((entry) => resolve(entry)));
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
    let current = start;
    while (true) {
      if (trusted.has(current)) return true;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return false;
}

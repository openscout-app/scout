import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function antigravitySettingsFilePath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

/**
 * Whether Antigravity CLI has trusted `folder` itself. Antigravity keeps trusted
 * folders as absolute paths in `trustedWorkspaces`, and unlike Claude Code a
 * trusted folder does not cover the folders inside it: with ~/dev/openscout
 * trusted, 1.5.20 still asks about ~/dev/openscout/scout. An unreadable or
 * missing settings file means not trusted, so the caller avoids the dialog.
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
  return [...candidates].some((candidate) => trusted.has(candidate));
}

import { readFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

/**
 * The retired `apps` section of the state settings.json. It named the Scout.app
 * and the ScoutMenu.app that the runtime kept running. Nothing acts on it now;
 * host inventory reads it only to report that it is still there.
 */
export type LegacyAppsSettings = {
  path: string;
  menuEnabled: boolean;
  scoutAppPath: string | null;
};

/** Null when the file cannot be read or has no `apps` section. Never writes. */
export function readLegacyAppsSettings(settingsPath: string): LegacyAppsSettings | null {
  let settings: { apps?: unknown } | null;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof settings;
  } catch {
    return null;
  }
  const apps = settings?.apps as { scoutAppPath?: unknown; menu?: { enabled?: unknown } | null } | null | undefined;
  if (!apps || typeof apps !== "object") return null;
  const appPath = typeof apps.scoutAppPath === "string" ? apps.scoutAppPath.trim() : "";
  return {
    path: settingsPath,
    menuEnabled: apps.menu?.enabled === true,
    scoutAppPath: isAbsolute(appPath) ? normalize(appPath).replace(/\/+$/u, "") : null,
  };
}

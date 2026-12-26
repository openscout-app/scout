import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { deriveOpenScoutInstanceLayout } from "./instance.js";
import type { RuntimeEnv } from "./portable-types.js";
import { untrustedPathMetadata } from "./path-trust.js";

/** Transitional app entry configuration. This is not an extension autostart registry. */
type LegacyAppServices = {
  version: 1;
  web?: { entry?: string | null };
  scoutbot?: { enabled?: boolean; entry?: string | null };
};

export function legacyAppServicesPath(env: RuntimeEnv): string {
  const layout = deriveOpenScoutInstanceLayout({ env, home: env.HOME?.trim() || homedir() });
  return join(env.OPENSCOUT_SUPPORT_DIRECTORY?.trim() || layout.supportDirectory, "legacy-app-services.json");
}

function readConfig(env: RuntimeEnv): LegacyAppServices | null {
  const path = legacyAppServicesPath(env);
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("not a regular file");
    const problem = untrustedPathMetadata(path, info);
    if (problem) throw new Error(problem);
    // Read the same file whose ownership/mode was checked, across atomic updates.
    text = readFileSync(fd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Cannot read app service configuration ${path}: ${(error as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    if (text.length > 64 * 1024) throw new Error("configuration exceeds 64 KiB");
    const config = JSON.parse(text);
    if (!config || config.version !== 1) throw new Error("expected version 1");
    for (const key of ["web", "scoutbot"]) {
      const service = config[key];
      if (service === undefined) continue;
      if (!service || typeof service !== "object" || Array.isArray(service)) throw new Error(`invalid ${key}`);
      if (service.entry !== undefined && service.entry !== null && typeof service.entry !== "string") throw new Error(`invalid ${key}.entry`);
    }
    if (config.scoutbot?.enabled !== undefined && typeof config.scoutbot.enabled !== "boolean") throw new Error("invalid scoutbot.enabled");
    return config;
  } catch (error) {
    throw new Error(`Invalid app service configuration ${path}: ${(error as Error).message}`);
  }
}

function checkedEntry(value: string | null | undefined, role: string): string | null {
  const entry = value?.trim();
  if (!entry) return null;
  if (!isAbsolute(entry)) throw new Error(`${role} entry must be an absolute file path: ${entry}`);
  try {
    const info = statSync(entry);
    if (!info.isFile()) throw new Error("not a regular file");
    const problem = untrustedPathMetadata(entry, info);
    if (problem) throw new Error(problem);
  } catch (error) {
    throw new Error(`Configured ${role} entry is unavailable: ${entry}: ${(error as Error).message}`);
  }
  return entry;
}

export function resolveLegacyWebEntry(env: RuntimeEnv, _moduleDirectory: string): string | null {
  if (env.OPENSCOUT_WEB_SERVER_ENTRY !== undefined) return checkedEntry(env.OPENSCOUT_WEB_SERVER_ENTRY, "web");
  const config = readConfig(env);
  // A present file is authoritative, including an absent/null web entry.
  if (config) return checkedEntry(config.web?.entry, "web");
  return null;
}

export type LegacyWebEntryConfig = {
  path: string;
  /** The configured entry, unchecked. Null when the file or the entry is absent. */
  entry: string | null;
  /** Why the file could not be read. */
  error: string | null;
};

/** What the file names for web, for reports. Never throws, and says nothing about whether the entry can run. */
export function readLegacyWebEntryConfig(env: RuntimeEnv): LegacyWebEntryConfig {
  const path = legacyAppServicesPath(env);
  try {
    return { path, entry: readConfig(env)?.web?.entry?.trim() || null, error: null };
  } catch (error) {
    return { path, entry: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export type LegacyWebEntryChange = {
  path: string;
  before: string | null;
  after: string;
  /** The file's next contents, or null when it already names the entry. */
  text: string | null;
};

/**
 * What the file holds once `entry` is its web entry. Every other setting is
 * kept, except a `web.staticRoot`: it describes the entry being replaced.
 * Writes nothing. Throws when the runtime would refuse the entry or the file.
 */
export function planLegacyWebEntry(env: RuntimeEnv, entry: string): LegacyWebEntryChange {
  const after = checkedEntry(entry, "web");
  if (!after) throw new Error("The web entry is empty");
  const path = legacyAppServicesPath(env);
  const config = readConfig(env);
  const before = config?.web?.entry?.trim() || null;
  if (before === after) return { path, before, after, text: null };
  const { staticRoot: _staticRoot, ...web } = (config?.web ?? {}) as Record<string, unknown>;
  return { path, before, after, text: `${JSON.stringify({ version: 1, ...config, web: { ...web, entry: after } }, null, 2)}\n` };
}

/** Replaces the file in one rename, mode 0600, flushed to disk. */
export function writeLegacyWebEntry(change: LegacyWebEntryChange): void {
  if (change.text === null) return;
  const directory = dirname(change.path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.legacy-app-services.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, change.text, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, change.path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function resolveLegacyScoutbotEntry(env: RuntimeEnv, entryOverride?: () => string | null): string | null {
  const flag = env.OPENSCOUT_SCOUTBOT_PROCESS?.trim().toLowerCase();
  if (flag !== undefined && !["", "0", "false", "off", "1", "true", "on", "managed"].includes(flag)) {
    throw new Error("OPENSCOUT_SCOUTBOT_PROCESS must explicitly enable or disable Scoutbot");
  }
  if (flag !== undefined && !["1", "true", "on", "managed"].includes(flag)) return null;
  // Read on each decision, not once at module import or daemon startup.
  const needsConfig = flag === undefined || (env.OPENSCOUT_SCOUTBOT_ENTRY === undefined && !entryOverride);
  const config = needsConfig ? readConfig(env) : null;
  if (flag === undefined && config?.scoutbot?.enabled !== true) return null;
  if (entryOverride) return entryOverride();
  const entry = checkedEntry(env.OPENSCOUT_SCOUTBOT_ENTRY !== undefined
    ? env.OPENSCOUT_SCOUTBOT_ENTRY : config?.scoutbot?.entry, "Scoutbot");
  if (!entry) throw new Error("Scoutbot is enabled but no explicit entry is configured");
  return entry;
}

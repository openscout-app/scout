import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  loadLayeredConfig,
  resolveGlobalSettingsPath,
  resolveLegacyGlobalSettingsPath,
} from "./layered-config.js";
import type { RuntimeEnv } from "./portable-types.js";
export {
  isAgentDormant,
  isAgentOnActiveField,
  isCollaborationDormant,
  isEndpointOnActiveField,
  TRUE_ACTIVITY_METADATA_KEYS,
  trueMetadataActivityAt,
} from "./registry.js";
import { assertTestIsolatedUserData } from "./support-paths.js";

/**
 * Runtime Active Lifecycle: one host-scoped configuration and one set of
 * active-field predicates shared by the broker, roster, radar, tail discovery,
 * boards, and retention sweeps.
 *
 * Configuration lives in `~/.openscout/settings.json` under `lifecycle`
 * (host-scoped — repository `.openscout/settings.json` files can never
 * override host lifecycle policy), with environment overrides:
 * - `OPENSCOUT_INACTIVITY_HOURS` (default 24, range 1–720)
 * - `OPENSCOUT_REVIEW_STALE_DAYS` (default 7, range 0–365, 0 disables)
 * - `OPENSCOUT_RETENTION_DAYS` (default 7, range 0–365, 0 disables)
 */

export const DEFAULT_LIFECYCLE_INACTIVITY_HOURS = 24;
export const MIN_LIFECYCLE_INACTIVITY_HOURS = 1;
export const MAX_LIFECYCLE_INACTIVITY_HOURS = 720;

export const DEFAULT_LIFECYCLE_REVIEW_STALE_DAYS = 7;
export const MIN_LIFECYCLE_REVIEW_STALE_DAYS = 0;
export const MAX_LIFECYCLE_REVIEW_STALE_DAYS = 365;

export const DEFAULT_LIFECYCLE_RETENTION_DAYS = 7;
export const MIN_LIFECYCLE_RETENTION_DAYS = 0;
export const MAX_LIFECYCLE_RETENTION_DAYS = 365;

export const LIFECYCLE_ENV_VARS = {
  inactivityHours: "OPENSCOUT_INACTIVITY_HOURS",
  reviewStaleDays: "OPENSCOUT_REVIEW_STALE_DAYS",
  retentionDays: "OPENSCOUT_RETENTION_DAYS",
} as const;

export type RuntimeLifecycleConfig = {
  /** Hours of inactivity before an agent, session, or abandoned execution leaves the active field. */
  inactivityHours: number;
  /** Days an untouched human-facing review or open question remains on the active board (0 disables). */
  reviewStaleDays: number;
  /** Days before already-inactive, unreferenced registrations and dormant manual entries are purged (0 disables). */
  retentionDays: number;
};

export type RuntimeLifecycleSettingsPatch = Partial<RuntimeLifecycleConfig>;

export type StoredRuntimeLifecycleSettings = Partial<RuntimeLifecycleConfig>;

export function parseLifecycleInactivityHours(value: unknown): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < MIN_LIFECYCLE_INACTIVITY_HOURS || numeric > MAX_LIFECYCLE_INACTIVITY_HOURS) {
    throw new Error(
      `must be a number between ${MIN_LIFECYCLE_INACTIVITY_HOURS} and ${MAX_LIFECYCLE_INACTIVITY_HOURS} hours`,
    );
  }
  return numeric;
}

export function parseLifecycleReviewStaleDays(value: unknown): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(numeric) || numeric < MIN_LIFECYCLE_REVIEW_STALE_DAYS || numeric > MAX_LIFECYCLE_REVIEW_STALE_DAYS) {
    throw new Error(
      `must be a whole number between ${MIN_LIFECYCLE_REVIEW_STALE_DAYS} and ${MAX_LIFECYCLE_REVIEW_STALE_DAYS} days (0 disables)`,
    );
  }
  return numeric;
}

export function parseLifecycleRetentionDays(value: unknown): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(numeric) || numeric < MIN_LIFECYCLE_RETENTION_DAYS || numeric > MAX_LIFECYCLE_RETENTION_DAYS) {
    throw new Error(
      `must be a whole number between ${MIN_LIFECYCLE_RETENTION_DAYS} and ${MAX_LIFECYCLE_RETENTION_DAYS} days (0 disables)`,
    );
  }
  return numeric;
}

function coerceValidNumber(
  value: unknown,
  parser: (raw: unknown) => number,
  fallback: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  try {
    return parser(value);
  } catch {
    return fallback;
  }
}

export function normalizeRuntimeLifecycleConfig(raw: unknown): RuntimeLifecycleConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return {
    inactivityHours: coerceValidNumber(obj.inactivityHours, parseLifecycleInactivityHours, DEFAULT_LIFECYCLE_INACTIVITY_HOURS),
    reviewStaleDays: coerceValidNumber(obj.reviewStaleDays, parseLifecycleReviewStaleDays, DEFAULT_LIFECYCLE_REVIEW_STALE_DAYS),
    retentionDays: coerceValidNumber(obj.retentionDays, parseLifecycleRetentionDays, DEFAULT_LIFECYCLE_RETENTION_DAYS),
  };
}

export function lifecycleInactivityMs(config: Pick<RuntimeLifecycleConfig, "inactivityHours">): number {
  return Math.round(config.inactivityHours * 60 * 60_000);
}

export function lifecycleReviewStaleMs(config: Pick<RuntimeLifecycleConfig, "reviewStaleDays">): number | null {
  return config.reviewStaleDays > 0 ? config.reviewStaleDays * 24 * 60 * 60_000 : null;
}

let lifecycleCache: {
  key: string;
  fileKey: string;
  checkedAt: number;
  value: RuntimeLifecycleConfig;
} | null = null;

const LIFECYCLE_CACHE_STAT_MS = 250;

function statFileKey(path: string): string {
  try {
    const stats = statSync(path);
    return `${stats.ino}:${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "missing";
  }
}

export function clearRuntimeLifecycleConfigCache(): void {
  lifecycleCache = null;
}

/**
 * Resolve the active host lifecycle policy from `~/.openscout/settings.json`
 * (falling back to legacy `~/.openscout/state/settings.json`), overlaid with
 * `OPENSCOUT_INACTIVITY_HOURS`, `OPENSCOUT_REVIEW_STALE_DAYS`, and
 * `OPENSCOUT_RETENTION_DAYS`.
 */
export function resolveRuntimeLifecycleConfig(options: {
  env?: RuntimeEnv;
  globalPath?: string;
  legacyGlobalPath?: string;
  now?: number;
} = {}): RuntimeLifecycleConfig {
  const env = options.env ?? process.env;
  const globalPath = resolve(options.globalPath ?? resolveGlobalSettingsPath(env));
  const legacyPath = resolve(options.legacyGlobalPath ?? resolveLegacyGlobalSettingsPath(env));
  const envKey = [
    env[LIFECYCLE_ENV_VARS.inactivityHours] ?? "",
    env[LIFECYCLE_ENV_VARS.reviewStaleDays] ?? "",
    env[LIFECYCLE_ENV_VARS.retentionDays] ?? "",
  ].join("\u0000");
  const cacheKey = `${globalPath}\u0000${legacyPath}\u0000${envKey}`;
  const now = options.now ?? Date.now();

  if (lifecycleCache && lifecycleCache.key === cacheKey && now - lifecycleCache.checkedAt < LIFECYCLE_CACHE_STAT_MS) {
    return lifecycleCache.value;
  }

  const fileKey = `${statFileKey(globalPath)}|${statFileKey(legacyPath)}`;
  if (lifecycleCache && lifecycleCache.key === cacheKey && lifecycleCache.fileKey === fileKey) {
    lifecycleCache.checkedAt = now;
    return lifecycleCache.value;
  }

  const layered = loadLayeredConfig({
    projectRoot: null,
    env,
    globalPath,
    legacyGlobalPath: legacyPath,
  });
  const value = normalizeRuntimeLifecycleConfig(layered.effective.lifecycle);
  lifecycleCache = { key: cacheKey, fileKey, checkedAt: now, value };
  return value;
}

/** Read raw stored `lifecycle` overrides from `~/.openscout/settings.json` (no defaults applied). */
export function readStoredRuntimeLifecycleSettings(options: {
  env?: RuntimeEnv;
  globalPath?: string;
} = {}): StoredRuntimeLifecycleSettings {
  const env = options.env ?? process.env;
  const globalPath = resolve(options.globalPath ?? resolveGlobalSettingsPath(env));
  if (!existsSync(globalPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(globalPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const section = (raw as Record<string, unknown>).lifecycle;
    if (!section || typeof section !== "object" || Array.isArray(section)) return {};
    const record = section as Record<string, unknown>;
    const stored: StoredRuntimeLifecycleSettings = {};
    if (typeof record.inactivityHours === "number" && Number.isFinite(record.inactivityHours)) {
      stored.inactivityHours = record.inactivityHours;
    }
    if (typeof record.reviewStaleDays === "number" && Number.isFinite(record.reviewStaleDays)) {
      stored.reviewStaleDays = record.reviewStaleDays;
    }
    if (typeof record.retentionDays === "number" && Number.isFinite(record.retentionDays)) {
      stored.retentionDays = record.retentionDays;
    }
    return stored;
  } catch {
    return {};
  }
}

/**
 * Atomically persist `lifecycle` overrides into `~/.openscout/settings.json`,
 * preserving every other key in the file. Passing `undefined` for a field
 * clears that override back to its built-in default.
 */
export function writeStoredRuntimeLifecycleSettings(
  next: StoredRuntimeLifecycleSettings,
  options: { env?: RuntimeEnv; globalPath?: string } = {},
): void {
  const env = options.env ?? process.env;
  const globalPath = resolve(options.globalPath ?? resolveGlobalSettingsPath(env));
  if (!options.globalPath) {
    assertTestIsolatedUserData("write OpenScout global settings", "OPENSCOUT_HOME");
  }

  let existing: Record<string, unknown> = {};
  if (existsSync(globalPath)) {
    const parsed = JSON.parse(readFileSync(globalPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = { ...(parsed as Record<string, unknown>) };
    }
  }

  const existingSection = existing.lifecycle && typeof existing.lifecycle === "object" && !Array.isArray(existing.lifecycle)
    ? { ...(existing.lifecycle as Record<string, unknown>) }
    : {};

  if (next.inactivityHours === undefined) delete existingSection.inactivityHours;
  else existingSection.inactivityHours = parseLifecycleInactivityHours(next.inactivityHours);

  if (next.reviewStaleDays === undefined) delete existingSection.reviewStaleDays;
  else existingSection.reviewStaleDays = parseLifecycleReviewStaleDays(next.reviewStaleDays);

  if (next.retentionDays === undefined) delete existingSection.retentionDays;
  else existingSection.retentionDays = parseLifecycleRetentionDays(next.retentionDays);

  if (Object.keys(existingSection).length === 0) {
    delete existing.lifecycle;
  } else {
    existing.lifecycle = existingSection;
  }

  mkdirSync(dirname(globalPath), { recursive: true });
  const tmpPath = `${globalPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  renameSync(tmpPath, globalPath);
  clearRuntimeLifecycleConfigCache();
}

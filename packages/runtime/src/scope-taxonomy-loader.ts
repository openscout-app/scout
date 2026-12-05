/**
 * Declarative architect-managed Scope Taxonomy loader.
 *
 * Reads optional JSON from ~/.openscout/scope-taxonomy.json (or
 * OPENSCOUT_SCOPE_TAXONOMY_PATH), validates against the built-in system
 * taxonomy, and hot-reloads cleanly on mtime change without executing user
 * TypeScript inside the broker.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SCOPE_TAXONOMY,
  createScopeTaxonomy,
  type ScopeTaxonomy,
  type ScopeTaxonomyExtension,
} from "@openscout/protocol";
import { resolveOpenScoutHomeForEnv } from "./support-paths.js";

export const SCOPE_TAXONOMY_PATH_ENV = "OPENSCOUT_SCOPE_TAXONOMY_PATH";

export type LoadedScopeTaxonomy = {
  taxonomy: ScopeTaxonomy;
  path: string | null;
  loadedAt: number;
  error: string | null;
};

type CacheEntry = {
  path: string;
  mtimeMs: number;
  result: LoadedScopeTaxonomy;
};

const MAX_TAXONOMY_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 32;
const cache = new Map<string, CacheEntry>();

export function resolveScopeTaxonomyPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[SCOPE_TAXONOMY_PATH_ENV]?.trim();
  if (explicit) return explicit;
  return join(resolveOpenScoutHomeForEnv(env), "scope-taxonomy.json");
}

export function loadScopeTaxonomy(options?: {
  path?: string;
  env?: Record<string, string | undefined>;
  strict?: boolean;
}): LoadedScopeTaxonomy {
  const filePath = options?.path ?? resolveScopeTaxonomyPath(options?.env ?? process.env);
  if (!existsSync(filePath)) {
    return {
      taxonomy: DEFAULT_SCOPE_TAXONOMY,
      path: null,
      loadedAt: Date.now(),
      error: null,
    };
  }

  let mtimeMs = 0;
  let sizeBytes = 0;
  try {
    const info = statSync(filePath);
    mtimeMs = info.mtimeMs;
    sizeBytes = info.size;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options?.strict) throw new Error(`Failed to stat scope taxonomy at ${filePath}: ${message}`);
    return { taxonomy: DEFAULT_SCOPE_TAXONOMY, path: filePath, loadedAt: Date.now(), error: message };
  }

  if (sizeBytes > MAX_TAXONOMY_BYTES) {
    const message = `Scope taxonomy file exceeds maximum size (${MAX_TAXONOMY_BYTES} bytes).`;
    if (options?.strict) throw new Error(message);
    return { taxonomy: DEFAULT_SCOPE_TAXONOMY, path: filePath, loadedAt: Date.now(), error: message };
  }

  const existing = cache.get(filePath);
  if (existing && existing.mtimeMs === mtimeMs && !options?.strict) {
    return existing.result;
  }

  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as ScopeTaxonomyExtension;
    const taxonomy = createScopeTaxonomy(parsed);
    const result: LoadedScopeTaxonomy = {
      taxonomy,
      path: filePath,
      loadedAt: Date.now(),
      error: null,
    };
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(filePath, { path: filePath, mtimeMs, result });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options?.strict) {
      throw new Error(`Invalid scope taxonomy at ${filePath}: ${message}`);
    }
    return {
      taxonomy: DEFAULT_SCOPE_TAXONOMY,
      path: filePath,
      loadedAt: Date.now(),
      error: message,
    };
  }
}

export function resetScopeTaxonomyCache(): void {
  cache.clear();
}

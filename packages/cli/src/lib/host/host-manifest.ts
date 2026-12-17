import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SCOUT_MCP_CORE_TOOL_CATALOG } from "@openscout/protocol";

import { resolveCliVersionInfo } from "../../cli/version.ts";

export const HOST_MANIFEST_SCHEMA = "scout.host.manifest/v1" as const;

export type BundledExtensionManifestEntry = {
  version: string;
  /** SHA-256 hex digest matching `scoutExtensionDigest` when staged in dist; null when running unbundled from source. */
  treeDigest: string | null;
  relativePath: string;
};

export type HostManifest = {
  schema: typeof HOST_MANIFEST_SCHEMA;
  cliVersion: string;
  commit: string | null;
  coreToolCatalogDigest: string;
  bundledExtensions: Record<string, BundledExtensionManifestEntry>;
  source: "dist" | "live";
};

/**
 * Deterministic SHA-256 hex prefix (16 chars) over the canonical `mcp:core`
 * tool catalog. Shared between the local host manifest, the mesh bridge hello,
 * and the hosted gateway so drift between host and cloud is immediately visible.
 */
export function computeCoreToolCatalogDigest(
  catalog: ReadonlyArray<{ name: string; access: string }> = SCOUT_MCP_CORE_TOOL_CATALOG,
): string {
  const canonical = [...catalog]
    .map((entry) => `${entry.name}:${entry.access}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function candidateManifestPaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    // Running from dist/main.mjs (or a dist chunk)
    resolve(here, "host-manifest.json"),
    resolve(here, "..", "host-manifest.json"),
    // Running from source inside packages/cli/src/lib/host/
    resolve(here, "..", "..", "..", "dist", "host-manifest.json"),
  ];
}

/**
 * Load the expected host manifest shipped inside `@openscout/scout` (`dist/host-manifest.json`).
 * Falls back to a live manifest derived from `resolveCliVersionInfo()` when running from source
 * before a build has run. Never writes and never throws.
 */
export function loadHostManifest(overridePath?: string): HostManifest {
  const paths = overridePath ? [overridePath] : candidateManifestPaths();
  for (const candidate of paths) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Partial<HostManifest>;
      if (
        parsed.schema === HOST_MANIFEST_SCHEMA
        && typeof parsed.cliVersion === "string"
        && typeof parsed.coreToolCatalogDigest === "string"
      ) {
        return {
          schema: HOST_MANIFEST_SCHEMA,
          cliVersion: parsed.cliVersion,
          commit: typeof parsed.commit === "string" ? parsed.commit : null,
          coreToolCatalogDigest: parsed.coreToolCatalogDigest,
          bundledExtensions:
            parsed.bundledExtensions && typeof parsed.bundledExtensions === "object"
              ? parsed.bundledExtensions
              : {},
          source: "dist",
        };
      }
    } catch {
      // Fall through to live manifest.
    }
  }
  const info = resolveCliVersionInfo();
  return {
    schema: HOST_MANIFEST_SCHEMA,
    cliVersion: info.version,
    commit: info.commit,
    coreToolCatalogDigest: computeCoreToolCatalogDigest(),
    bundledExtensions: {},
    source: "live",
  };
}

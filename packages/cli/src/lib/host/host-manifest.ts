import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { computeCoreToolCatalogDigest } from "@openscout/protocol";
import { HOST_MANIFEST_SCHEMA, readHostManifestFile, type HostManifest } from "@openscout/runtime/host-inventory";

import { resolveCliVersionInfo } from "../shared/version.ts";

export { computeCoreToolCatalogDigest, HOST_MANIFEST_SCHEMA, type HostManifest };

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
    const manifest = readHostManifestFile(candidate);
    if (manifest) return manifest;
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

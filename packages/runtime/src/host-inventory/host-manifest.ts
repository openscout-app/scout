import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { computeCoreToolCatalogDigest } from "@openscout/protocol";

import { loadOpenScoutRuntimeBuildIdentity } from "../build-info.js";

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

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** A built `host-manifest.json`, or null when it is absent or not one. */
export function readHostManifestFile(path: string): HostManifest | null {
  const parsed = readJsonObject(path) as Partial<HostManifest> | null;
  if (
    parsed?.schema !== HOST_MANIFEST_SCHEMA
    || typeof parsed.cliVersion !== "string"
    || typeof parsed.coreToolCatalogDigest !== "string"
  ) return null;
  return {
    schema: HOST_MANIFEST_SCHEMA,
    cliVersion: parsed.cliVersion,
    commit: typeof parsed.commit === "string" ? parsed.commit : null,
    coreToolCatalogDigest: parsed.coreToolCatalogDigest,
    bundledExtensions:
      parsed.bundledExtensions && typeof parsed.bundledExtensions === "object" ? parsed.bundledExtensions : {},
    source: "dist",
  };
}

export type ScoutCliPackage = {
  /** Root of the @openscout/scout package this runtime ships with. */
  root: string;
  version: string | null;
  /** Commit of the built package; null when it has not been built. */
  builtCommit: string | null;
  /** The package is source in a checkout, not an install. */
  checkout: boolean;
};

const CLI_PACKAGE_NAME = "@openscout/scout";

/**
 * The CLI package that carries this runtime: the install it is bundled into, or
 * `packages/cli` beside it in a checkout. Null when there is neither.
 */
export function findScoutCliPackage(from: string = dirname(fileURLToPath(import.meta.url))): ScoutCliPackage | null {
  for (let directory = from; ; directory = dirname(directory)) {
    for (const root of [directory, join(directory, "packages", "cli")]) {
      const manifest = readJsonObject(join(root, "package.json"));
      if (manifest?.name !== CLI_PACKAGE_NAME) continue;
      const built = readJsonObject(join(root, "dist", "build-manifest.json"));
      return {
        root,
        version: typeof manifest.version === "string" ? manifest.version : null,
        builtCommit: typeof built?.commit === "string" ? built.commit : null,
        checkout: existsSync(join(root, "src", "main.ts")),
      };
    }
    if (dirname(directory) === directory) return null;
  }
}

/** The manifest the CLI package shipped with, or a live one when it has not been built. Never throws. */
export function loadScoutHostManifest(cli: ScoutCliPackage | null = findScoutCliPackage()): HostManifest {
  return (cli && readHostManifestFile(join(cli.root, "dist", "host-manifest.json"))) ?? {
    schema: HOST_MANIFEST_SCHEMA,
    cliVersion: cli?.version ?? loadOpenScoutRuntimeBuildIdentity().version ?? "0.0.0",
    commit: cli?.builtCommit ?? null,
    coreToolCatalogDigest: computeCoreToolCatalogDigest(),
    bundledExtensions: {},
    source: "live",
  };
}

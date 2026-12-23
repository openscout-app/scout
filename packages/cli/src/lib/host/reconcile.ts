import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findScoutExtension, scoutExtensionDigest } from "@openscout/runtime/extensions";

import { mutateScoutExtension, type ScoutExtensionInstallReceipt } from "../../cli/extensions/extension-install.ts";
import { resolveCliVersionInfo } from "../shared/version.ts";

export type BundledExtensionReconcileStatus =
  | "current"
  | "installed"
  | "updated"
  | "planned"
  | "skipped-tombstone"
  | "skipped-override"
  | "skipped-unavailable"
  | "error";

export type BundledExtensionReconcileEntry = {
  name: string;
  status: BundledExtensionReconcileStatus;
  sourceDir: string | null;
  expectedDigest: string | null;
  installedDigest: string | null;
  receipt?: ScoutExtensionInstallReceipt;
  error?: string;
};

export type ReconcileBundledExtensionsOptions = {
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
  names?: readonly string[];
  cliVersion?: string;
  /** Optional map of extension name -> staged artifact directory (used by tests). */
  bundledDirs?: Record<string, string>;
};

export const DEFAULT_BUNDLED_EXTENSIONS = ["mesh"] as const;

export function bundledExtensionDigest(sourceDir: string): string | null {
  try {
    const manifestPath = join(sourceDir, "extension.json");
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { command?: unknown };
    if (typeof manifest.command !== "string" || !manifest.command.trim()) return null;
    const commandPath = resolve(sourceDir, manifest.command);
    if (!existsSync(commandPath)) return null;
    if (statSync(manifestPath).size > 16 * 1024 || statSync(commandPath).size > 32 * 1024 * 1024) {
      return null;
    }
    return createHash("sha256")
      .update(readFileSync(manifestPath))
      .update("\0")
      .update(readFileSync(commandPath))
      .digest("hex");
  } catch {
    return null;
  }
}

export function resolveBundledExtensionDir(name: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Running from dist/main.mjs or a chunk in dist/
    resolve(here, "extensions", name),
    resolve(here, "..", "extensions", name),
    // Running from source in packages/cli/src/lib/host/
    resolve(here, "..", "..", "..", "dist", "extensions", name),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "extension.json"))) return candidate;
  }
  return null;
}

/**
 * Reconcile core-bundled extensions (`mesh`, etc.) from `@openscout/scout`'s
 * staged `dist/extensions/<name>` into `~/.openscout/extensions/<name>` using
 * the existing `mutateScoutExtension` lock, generations, and receipts.
 *
 * Respects explicit operator overrides:
 * - A removed tombstone (`extension.removed === true`) stays removed.
 * - `OPENSCOUT_MESH_BRIDGE_BIN` skips `mesh` reconciliation (checkout override).
 * - Identical digest is a zero-write no-op.
 */
export function reconcileBundledExtensions(
  options: ReconcileBundledExtensionsOptions = {},
): BundledExtensionReconcileEntry[] {
  const env = options.env ?? process.env;
  const names = options.names ?? DEFAULT_BUNDLED_EXTENSIONS;
  const cliVersion = (options.cliVersion ?? resolveCliVersionInfo().version).replace(/[^a-zA-Z0-9._:-]/g, "-");
  const operationId = `bundled:${cliVersion}`;
  const results: BundledExtensionReconcileEntry[] = [];

  for (const name of names) {
    if (name === "mesh" && env.OPENSCOUT_MESH_BRIDGE_BIN?.trim()) {
      results.push({
        name,
        status: "skipped-override",
        sourceDir: null,
        expectedDigest: null,
        installedDigest: null,
      });
      continue;
    }

    const sourceDir = options.bundledDirs?.[name] ?? resolveBundledExtensionDir(name);
    const expectedDigest = sourceDir ? bundledExtensionDigest(sourceDir) : null;
    if (!sourceDir || !expectedDigest) {
      results.push({
        name,
        status: "skipped-unavailable",
        sourceDir: sourceDir ?? null,
        expectedDigest: null,
        installedDigest: null,
      });
      continue;
    }

    const existing = findScoutExtension(name, env);
    if (existing?.removed) {
      results.push({
        name,
        status: "skipped-tombstone",
        sourceDir,
        expectedDigest,
        installedDigest: null,
      });
      continue;
    }

    let installedDigest: string | null = null;
    if (existing && !existing.refused) {
      try {
        installedDigest = scoutExtensionDigest(existing);
      } catch {
        installedDigest = null;
      }
    }

    if (installedDigest && installedDigest === expectedDigest) {
      results.push({
        name,
        status: "current",
        sourceDir,
        expectedDigest,
        installedDigest,
      });
      continue;
    }

    if (options.dryRun) {
      results.push({
        name,
        status: "planned",
        sourceDir,
        expectedDigest,
        installedDigest,
      });
      continue;
    }

    try {
      const action = existing ? "update" : "install";
      const receipt = mutateScoutExtension(action, name, sourceDir, env, { operationId });
      results.push({
        name,
        status: action === "install" ? "installed" : "updated",
        sourceDir,
        expectedDigest,
        installedDigest,
        receipt,
      });
    } catch (error) {
      results.push({
        name,
        status: "error",
        sourceDir,
        expectedDigest,
        installedDigest,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

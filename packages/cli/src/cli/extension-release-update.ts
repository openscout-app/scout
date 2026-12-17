import { rmSync } from "node:fs";

import { compareScoutVersions } from "@openscout/protocol";

import type { ScoutCommandContext } from "./context.ts";
import { extractScoutExtensionArchiveBytes, fetchOfficialReleaseExtensionArchive, type FetchLike } from "./extension-archive.ts";
import { mutateScoutExtension } from "./extension-install.ts";
import { listScoutExtensions } from "./extensions.ts";
import { MESH_CHECKOUT_REBUILD_COMMAND, RELEASE_MANAGED_EXTENSIONS } from "./version-skew.ts";

/**
 * `scout update` moves release-managed extensions (the mesh bridge) onto the
 * same release as core. The runtime sees the new install digest and restarts
 * the bridge on its own. Builds from a checkout, and installs that predate
 * build records, are held unless --force, the same way a core checkout is.
 */

export type ReleaseExtensionStatus = "up-to-date" | "updated" | "would-change" | "held" | "skipped" | "failed";

export type ReleaseExtensionUpdate = {
  name: string;
  before: string | null;
  after: string | null;
  status: ReleaseExtensionStatus;
  message: string;
};

export type InstalledReleaseExtension = {
  name: string;
  version?: string;
  refused?: string;
  build?: { channel: "release" | "checkout" | "unknown" } | null;
};

export type ReleaseExtensionPlan = { install: boolean; status: ReleaseExtensionStatus; message: string };

export function planReleaseExtensionUpdate(extension: InstalledReleaseExtension, target: string, force: boolean): ReleaseExtensionPlan {
  const name = extension.name;
  const releaseCommand = `scout extensions update ${name} --from-release v${target}`;
  if (extension.refused) {
    return force ? { install: true, status: "would-change", message: `refused install (${extension.refused}) → ${target}` }
      : { install: false, status: "held", message: `${extension.refused}; run ${releaseCommand}` };
  }
  const channel = extension.build?.channel ?? null;
  if (!force && channel !== "release") {
    return { install: false, status: "held", message: channel === "checkout"
      ? `built from a checkout; to rebuild: ${MESH_CHECKOUT_REBUILD_COMMAND}`
      : `installed before Scout recorded where builds come from; run ${releaseCommand}` };
  }
  if (!force && channel === "release" && extension.version && compareScoutVersions(extension.version, target) === 0) {
    return { install: false, status: "up-to-date", message: `${target}` };
  }
  return { install: true, status: "would-change", message: `${extension.version ?? "unknown"} → ${target}` };
}

export type ReleaseExtensionUpdateDependencies = {
  list?: (env: NodeJS.ProcessEnv) => InstalledReleaseExtension[];
  install?: (name: string, tag: string, env: NodeJS.ProcessEnv) => Promise<string | null>;
  fetchImpl?: FetchLike;
};

/** Installs one official extension from a release; returns the installed version. */
export async function installReleaseExtension(name: string, tag: string, env: NodeJS.ProcessEnv, fetchImpl?: FetchLike): Promise<string | null> {
  const fetched = await fetchOfficialReleaseExtensionArchive(name, { tag, ...(fetchImpl ? { fetchImpl } : {}) });
  const extracted = extractScoutExtensionArchiveBytes(fetched.archiveBytes, { expectedSha256: fetched.sha256, label: fetched.assetName });
  try {
    return mutateScoutExtension("update", name, extracted.artifactDir, env).version;
  } finally {
    rmSync(extracted.tempDir, { recursive: true, force: true });
  }
}

export async function updateReleaseManagedExtensions(
  env: NodeJS.ProcessEnv,
  options: { target: string; check: boolean; force: boolean },
  deps: ReleaseExtensionUpdateDependencies = {},
): Promise<ReleaseExtensionUpdate[]> {
  const installed = (deps.list ?? ((value) => listScoutExtensions(value)))(env);
  const install = deps.install ?? ((name, tag, value) => installReleaseExtension(name, tag, value, deps.fetchImpl));
  const results: ReleaseExtensionUpdate[] = [];
  for (const name of RELEASE_MANAGED_EXTENSIONS) {
    const extension = installed.find((entry) => entry.name === name);
    if (!extension) continue;
    const before = extension.version ?? null;
    const plan = planReleaseExtensionUpdate(extension, options.target, options.force);
    if (!plan.install || options.check) {
      results.push({ name, before, after: before, status: plan.status, message: plan.message });
      continue;
    }
    try {
      const after = await install(name, `v${options.target}`, env);
      results.push({ name, before, after, status: "updated", message: `${before ?? "unknown"} → ${after ?? options.target}; the runtime restarts the bridge` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Releases published before extensions shipped with core have no archive.
      const missing = /was not listed|HTTP 404|not found/i.test(message);
      results.push({ name, before, after: before, status: missing ? "skipped" : "failed",
        message: missing ? `release v${options.target} has no ${name} build` : message });
    }
  }
  return results;
}

export function renderReleaseExtensionUpdates(results: readonly ReleaseExtensionUpdate[]): string {
  return results.map((result) => `  ${`ext ${result.name}`.padEnd(8)} ${result.status.padEnd(13)} ${result.message}`).join("\n");
}

export async function reportReleaseExtensionUpdates(
  context: ScoutCommandContext,
  options: { target: string; check: boolean; force: boolean },
  deps?: ReleaseExtensionUpdateDependencies,
): Promise<ReleaseExtensionUpdate[]> {
  const results = await updateReleaseManagedExtensions(context.env, options, deps);
  if (results.length && context.output.mode !== "json") context.output.writeText(renderReleaseExtensionUpdates(results));
  return results;
}

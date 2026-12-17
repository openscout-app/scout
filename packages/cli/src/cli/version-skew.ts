import { readFileSync } from "node:fs";

import { compareScoutVersions } from "@openscout/protocol";

/**
 * Compares the running Scout parts (CLI, runtime, release-managed extensions,
 * the live mesh bridge) with the latest published release, and names the exact
 * command that brings each stale part up to date. Read-only.
 */

/** Extensions published with every Scout release (scout-ext-<name>-<version>.tgz). */
export const RELEASE_MANAGED_EXTENSIONS = ["mesh"] as const;

export const SCOUT_UPDATE_COMMAND = "scout update";
export const MESH_CHECKOUT_REBUILD_COMMAND =
  "From your Scout checkout: git pull && bun run --cwd packages/mesh-extension build && scout extensions update mesh \"$PWD/packages/mesh-extension/dist/mesh\"";

export type VersionSkewStatus = "current" | "stale" | "ahead" | "checkout" | "unknown";

export type VersionSkewRow = {
  part: string;
  running: string | null;
  latest: string | null;
  status: VersionSkewStatus;
  detail?: string;
  fix?: string;
};

export type ExtensionBuildInput = { commit: string | null; builtAt: string | null; channel: "release" | "checkout" | "unknown" } | null | undefined;

export type VersionSkewInput = {
  latest: string | null;
  cli: { version: string | null; source?: string | null };
  runtime: { version: string | null; source?: string | null } | null;
  extensions: Array<{ name: string; version?: string; build?: ExtensionBuildInput; refused?: string }>;
  bridge: MeshBridgeRunningState | null;
};

export type MeshBridgeRunningState = {
  state: string | null;
  running: boolean;
  extensionVersion: string | null;
  extensionBuild: ExtensionBuildInput;
  artifactDigest: string | null;
};

function compare(part: string, running: string | null, latest: string | null, fix: string): VersionSkewRow {
  if (!running) return { part, running, latest, status: "unknown", detail: "version not reported" };
  if (!latest) return { part, running, latest, status: "unknown", detail: "latest release unavailable" };
  const order = compareScoutVersions(running, latest);
  if (order === null) return { part, running, latest, status: "unknown", detail: "version not comparable" };
  if (order < 0) return { part, running, latest, status: "stale", fix };
  return { part, running, latest, status: order > 0 ? "ahead" : "current" };
}

function corePart(part: "cli" | "runtime", value: { version: string | null; source?: string | null }, latest: string | null): VersionSkewRow {
  const row = compare(part, value.version, latest, SCOUT_UPDATE_COMMAND);
  if (value.source === "checkout" && row.status !== "current" && row.status !== "ahead") {
    return { ...row, status: "checkout", detail: "runs from a Scout checkout; scout update leaves it alone",
      ...(row.status === "stale" ? { fix: "Update the checkout (git pull) and rebuild it" } : {}) };
  }
  return row;
}

/** One extension build: a missing "build" block means it predates version tracking. */
function extensionBuildRow(part: string, version: string | null, build: ExtensionBuildInput, latest: string | null): VersionSkewRow {
  if (!build) {
    return { part, running: version, latest, status: "stale",
      detail: "built before Scout recorded extension builds; its version does not track core",
      fix: `scout extensions update ${part.replace(/^extension /, "").replace(/^mesh bridge$/, "mesh")} --from-release latest` };
  }
  const commit = build.commit ? ` (${build.commit})` : "";
  if (build.channel === "checkout") {
    const row = compare(part, version, latest, MESH_CHECKOUT_REBUILD_COMMAND);
    return { ...row, running: version ? `${version}${commit}` : null,
      status: row.status === "stale" ? "stale" : "checkout",
      detail: `built from a checkout${build.builtAt ? ` on ${build.builtAt.slice(0, 10)}` : ""}; scout update leaves it alone` };
  }
  const row = compare(part, version, latest, SCOUT_UPDATE_COMMAND);
  return { ...row, running: version ? `${version}${commit}` : null };
}

export function assessVersionSkew(input: VersionSkewInput): VersionSkewRow[] {
  const rows: VersionSkewRow[] = [corePart("cli", input.cli, input.latest)];
  if (input.runtime) rows.push(corePart("runtime", input.runtime, input.latest));
  for (const name of RELEASE_MANAGED_EXTENSIONS) {
    const extension = input.extensions.find((entry) => entry.name === name);
    if (!extension) continue;
    if (extension.refused) {
      rows.push({ part: `extension ${name}`, running: extension.version ?? null, latest: input.latest, status: "unknown",
        detail: extension.refused, fix: `scout extensions update ${name} --from-release latest` });
      continue;
    }
    rows.push(extensionBuildRow(`extension ${name}`, extension.version ?? null, extension.build, input.latest));
  }
  const bridge = input.bridge;
  if (bridge?.running) {
    const row = extensionBuildRow("mesh bridge", bridge.extensionVersion, bridge.extensionBuild, input.latest);
    const installed = input.extensions.find((entry) => entry.name === "mesh");
    if (row.status !== "stale" && installed?.version && bridge.extensionVersion && installed.version !== bridge.extensionVersion) {
      rows.push({ ...row, status: "stale", detail: `still runs ${bridge.extensionVersion}; ${installed.version} is installed`,
        fix: "scout restart" });
    } else {
      rows.push(row);
    }
  }
  return rows;
}

export function staleVersionRows(rows: readonly VersionSkewRow[]): VersionSkewRow[] {
  return rows.filter((row) => row.status === "stale");
}

export function renderVersionSkewRow(row: VersionSkewRow): string {
  const versions = row.latest && row.running && row.status === "stale" ? `${row.running} → ${row.latest}` : row.running ?? "unknown";
  return `${row.part}: ${row.status} (${versions})${row.detail ? ` — ${row.detail}` : ""}${row.fix ? `\n    fix: ${row.fix}` : ""}`;
}

/** The supervisor's record of the bridge it runs (runtime/mesh-bridge.json). */
export function readMeshBridgeRunningState(
  statePath: string,
  isAlive: (pid: number) => boolean = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
): MeshBridgeRunningState | null {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const pid = typeof record.pid === "number" ? record.pid : null;
  const build = record.extensionBuild && typeof record.extensionBuild === "object"
    ? record.extensionBuild as Record<string, unknown> : null;
  return {
    state: typeof record.state === "string" ? record.state : null,
    running: record.state === "running" && pid !== null && isAlive(pid),
    extensionVersion: typeof record.extensionVersion === "string" ? record.extensionVersion : null,
    extensionBuild: build ? {
      commit: typeof build.commit === "string" ? build.commit : null,
      builtAt: typeof build.builtAt === "string" ? build.builtAt : null,
      channel: build.channel === "release" || build.channel === "checkout" ? build.channel : "unknown",
    } : null,
    artifactDigest: typeof record.artifactDigest === "string" ? record.artifactDigest : null,
  };
}

/** Gathers the inputs from this host; the npm lookup is bounded so doctor stays fast offline. */
export async function loadVersionSkew(input: {
  env: NodeJS.ProcessEnv;
  supportDirectory: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  latestTimeoutMs?: number;
}): Promise<{ rows: VersionSkewRow[]; latestError: string | null }> {
  const [{ loadHostInventory }, { resolveNpmPackageVersion }, { listScoutExtensions }, { meshBridgeStatePath }] = await Promise.all([
    import("../lib/host/inventory.ts"), import("./commands/update.ts"), import("./extensions.ts"), import("@openscout/runtime"),
  ]);
  let latestError: string | null = null;
  const latest = await Promise.race([
    resolveNpmPackageVersion(null, { env: input.env, fetch: input.fetch ?? fetch }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), input.latestTimeoutMs ?? 4_000).unref?.()),
  ]).catch((error: unknown) => { latestError = error instanceof Error ? error.message : String(error); return null; });
  const inventory = await loadHostInventory({ env: input.env }).catch(() => null);
  const { SCOUT_APP_VERSION } = await import("../lib/shared/product.ts");
  const cli = inventory?.facets.cli;
  const runtime = inventory?.facets.runtime;
  const rows = assessVersionSkew({
    latest,
    cli: { version: cli?.version ?? SCOUT_APP_VERSION, source: cli?.source ?? null },
    runtime: runtime && runtime.install !== "missing" ? { version: runtime.version, source: runtime.source } : null,
    extensions: listScoutExtensions(input.env).map((extension) => ({ name: extension.name, version: extension.version,
      build: extension.build, ...(extension.refused ? { refused: extension.refused } : {}) })),
    bridge: readMeshBridgeRunningState(meshBridgeStatePath(input.supportDirectory)),
  });
  return { rows, latestError };
}

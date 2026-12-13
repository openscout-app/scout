import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RuntimeEnv } from "./portable-types.js";
import { openScoutInstanceMeshRefusal } from "./instance.js";
import { openScoutNetworkDiscoveryEnabled } from "./open-scout-network.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

export type BrokerAdvertiseScope = "local" | "mesh";

export const DEFAULT_ADVERTISE_SCOPE: BrokerAdvertiseScope = "local";

/**
 * Optional reader of the support-dir mesh-bind.json desired scope. Injected
 * lazily so callers do not import the bind controller (cycle risk).
 */
export type PersistedAdvertiseScopeReader = () => BrokerAdvertiseScope | null;

/** Support-dir file written by POST /v1/mesh/bind (reboot restore, §11.5). */
export const MESH_BIND_CONFIG_FILE = "mesh-bind.json";

export type MeshBindPersistedConfig = {
  version: 1;
  advertiseScope: BrokerAdvertiseScope;
};

export function meshBindConfigPath(supportDirectory?: string): string {
  const dir = supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
  return join(dir, MESH_BIND_CONFIG_FILE);
}

/** Read persisted desired advertise scope, if any. */
export function readPersistedAdvertiseScope(
  supportDirectory?: string,
): BrokerAdvertiseScope | null {
  const path = meshBindConfigPath(supportDirectory);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as MeshBindPersistedConfig;
    if (parsed.version !== 1) return null;
    if (parsed.advertiseScope === "mesh" || parsed.advertiseScope === "local") {
      return parsed.advertiseScope;
    }
  } catch {
    // corrupt file — ignore and fall through to env default
  }
  return null;
}

/** Write desired advertise scope (reboot restore; no service restart). */
export function writePersistedAdvertiseScope(
  scope: BrokerAdvertiseScope,
  supportDirectory?: string,
): void {
  const path = meshBindConfigPath(supportDirectory);
  mkdirSync(dirname(path), { recursive: true });
  const payload: MeshBindPersistedConfig = { version: 1, advertiseScope: scope };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

export function resolveAdvertiseScope(
  env: RuntimeEnv = process.env,
  readPersisted: PersistedAdvertiseScopeReader | null = null,
): BrokerAdvertiseScope {
  // A non-prod OPENSCOUT_INSTANCE stays local unless explicitly opted in.
  if (openScoutInstanceMeshRefusal(env)) return "local";
  // Persisted bind posture wins over env so a reboot restores the announced
  // scope (docs/proposals/mesh-trust-cone.md §11.5). Env remains the boot
  // default when nothing has been persisted.
  const persisted = readPersisted?.() ?? null;
  if (persisted === "mesh" || persisted === "local") {
    return persisted;
  }
  if (openScoutNetworkDiscoveryEnabled(env)) return "mesh";
  const raw = (env.OPENSCOUT_ADVERTISE_SCOPE ?? "").trim().toLowerCase();
  if (raw === "mesh") return "mesh";
  if (raw === "local") return "local";
  return DEFAULT_ADVERTISE_SCOPE;
}

export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  return trimmed === "127.0.0.1" || trimmed === "::1" || trimmed === "[::1]" || trimmed === "localhost";
}

export function isWildcardHost(host: string): boolean {
  const trimmed = host.trim();
  return trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]";
}

export function isUnreachableMeshBrokerUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return isLoopbackHost(host) || isWildcardHost(host);
  } catch {
    return false;
  }
}

export function normalizeBrokerUrl(value: string): string {
  try {
    return new URL(value).toString();
  } catch {
    return value.trim();
  }
}

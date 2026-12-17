/**
 * What a mesh bridge says about itself when it connects to the relay, and how
 * any surface (doctor, bridge status, the hosted gateway) decides whether a
 * Scout part is behind the latest release.
 */

/** Bump when the relay envelope grammar changes incompatibly. */
export const MESH_BRIDGE_PROTOCOL_VERSION = 1;

/** WebSocket upgrade headers the bridge sends; relays that predate them ignore them. */
export const MESH_BRIDGE_IDENTITY_HEADERS = {
  version: "x-scout-bridge-version",
  commit: "x-scout-bridge-commit",
  builtAt: "x-scout-bridge-built-at",
  protocol: "x-scout-bridge-protocol",
  channel: "x-scout-bridge-channel",
} as const;

/**
 * - `release`: a published release artifact.
 * - `checkout`: built from a local Scout checkout.
 * - `cli`: the bridge built into the `scout` CLI (`OPENSCOUT_MESH_BRIDGE_BIN`).
 * - `source`: run unbundled from source.
 */
export type MeshBridgeBuildChannel = "release" | "checkout" | "cli" | "source";

export interface MeshBridgeBuildIdentity {
  /** Scout (core) release the bridge was built from. */
  version: string;
  commit: string | null;
  builtAt: string | null;
  protocol: number;
  channel: MeshBridgeBuildChannel;
}

const CHANNELS: readonly MeshBridgeBuildChannel[] = ["release", "checkout", "cli", "source"];
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function meshBridgeIdentityHeaders(identity: MeshBridgeBuildIdentity): Record<string, string> {
  const h = MESH_BRIDGE_IDENTITY_HEADERS;
  return {
    [h.version]: identity.version,
    [h.protocol]: String(identity.protocol),
    [h.channel]: identity.channel,
    ...(identity.commit ? { [h.commit]: identity.commit } : {}),
    ...(identity.builtAt ? { [h.builtAt]: identity.builtAt } : {}),
  };
}

/** Reads the identity headers; null when the bridge sent no usable version (it predates them). */
export function readMeshBridgeIdentityHeaders(get: (name: string) => string | null | undefined): MeshBridgeBuildIdentity | null {
  const h = MESH_BRIDGE_IDENTITY_HEADERS;
  const version = get(h.version)?.trim();
  if (!version || !VERSION_PATTERN.test(version) || version.length > 64) return null;
  const commit = get(h.commit)?.trim() ?? "";
  const builtAt = get(h.builtAt)?.trim() ?? "";
  const protocol = Number(get(h.protocol));
  const channel = get(h.channel)?.trim() as MeshBridgeBuildChannel | undefined;
  return {
    version,
    commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit : null,
    builtAt: builtAt.length <= 40 && !Number.isNaN(Date.parse(builtAt)) ? builtAt : null,
    protocol: Number.isInteger(protocol) && protocol > 0 && protocol < 1000 ? protocol : 1,
    channel: channel && CHANNELS.includes(channel) ? channel : "source",
  };
}

/**
 * Compares two Scout versions (`major.minor.patch[-pre]`). A prerelease sorts
 * before its release. Returns null when either side is not a version.
 */
export function compareScoutVersions(left: string, right: string): -1 | 0 | 1 | null {
  const parse = (value: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
    return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null } : null;
  };
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i]! !== b.core[i]!) return a.core[i]! < b.core[i]! ? -1 : 1;
  }
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

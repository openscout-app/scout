import { MESH_BRIDGE_PROTOCOL_VERSION, meshBridgeIdentityHeaders, type MeshBridgeBuildIdentity } from "@openscout/protocol";
import manifest from "../package.json";

/**
 * What this bridge build says about itself. scripts/build.ts embeds it; the
 * relay records it on connect, so a bridge that missed an update is named as
 * stale instead of failing without a reason.
 */
export type BridgeBuildIdentity = MeshBridgeBuildIdentity;
export const BRIDGE_PROTOCOL_VERSION = MESH_BRIDGE_PROTOCOL_VERSION;
export const bridgeIdentityHeaders = meshBridgeIdentityHeaders;

declare const SCOUT_MESH_BUILD_IDENTITY: string | undefined;

function embedded(): string | undefined {
  // Replaced at build time by scripts/build.ts; undefined when running from source.
  try { return typeof SCOUT_MESH_BUILD_IDENTITY === "string" ? SCOUT_MESH_BUILD_IDENTITY : undefined; }
  catch { return undefined; }
}

export function parseBridgeBuildIdentity(raw: string | undefined, fallbackVersion: string): BridgeBuildIdentity {
  const fallback: BridgeBuildIdentity = { version: fallbackVersion, commit: null, builtAt: null, protocol: BRIDGE_PROTOCOL_VERSION, channel: "source" };
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw) as Partial<BridgeBuildIdentity>;
    return {
      version: typeof value.version === "string" && value.version ? value.version : fallbackVersion,
      commit: typeof value.commit === "string" && /^[0-9a-f]{7,40}$/.test(value.commit) ? value.commit : null,
      builtAt: typeof value.builtAt === "string" && !Number.isNaN(Date.parse(value.builtAt)) ? value.builtAt : null,
      protocol: BRIDGE_PROTOCOL_VERSION,
      channel: value.channel === "release" || value.channel === "checkout" ? value.channel : "source",
    };
  } catch {
    return fallback;
  }
}

export function bridgeBuildIdentity(): BridgeBuildIdentity {
  return parseBridgeBuildIdentity(embedded(), manifest.version);
}

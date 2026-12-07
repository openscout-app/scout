import type { ScoutPrincipal } from "@openscout/protocol";
import type { RuntimeRequestTransportContext } from "./portable-types.js";

/** Convert verified transport evidence, not HTTP headers or actor claims. */
export function transportPrincipal(context?: RuntimeRequestTransportContext): ScoutPrincipal | undefined {
  if (!context) return undefined;
  if (context.principal) return context.principal;
  if (context.scoped) {
    const { networkId, deviceId, principalId } = context.scoped;
    return { kind: "scoped_device", networkId, deviceId, principalId };
  }
  if (context.guest) return { kind: "guest", keyId: context.guest.keyId, grantId: context.guest.grantId };
  if (context.peer) return { kind: "mesh_peer", keyId: context.peer.keyId, tier: context.peer.tier };
  if (context.transport !== "loopback" && context.transport !== "unix-socket") return undefined;
  if (context.operator) return { kind: "local_operator" };
  // Socket provenance only: a loopback process is not an authenticated person.
  return { kind: "local_process", transport: context.transport };
}

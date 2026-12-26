import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pairingTrustOwner } from "./pairing-security/trust-owner.js";
import { resolveOpenScoutHome, resolveOpenScoutSupportPaths } from "./support-paths.js";

// The host store publishes immutable generations; only the newest is live.
// Never consult the legacy trusted-peers projection or a runtime snapshot.
export function hasPendingPairingRequest(directory: string, now = Date.now()): boolean {
  if (!existsSync(directory)) return false;
  let latest = -1;
  for (const name of readdirSync(directory)) {
    const match = /^pair-requests(?:\.(\d+))?\.json$/.exec(name);
    if (match) latest = Math.max(latest, Number(match[1] ?? 0));
  }
  if (latest < 0) return false;
  const path = join(directory, latest ? `pair-requests.${latest}.json` : "pair-requests.json");
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data?.requests) && data.requests.some((row: { status: string; expiresAt: number }) =>
      (row?.status === "pending" || row?.status === "approved") && row.expiresAt > now);
  } catch (error) {
    // A superseded generation may disappear between readdir and read.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function hasPersistentPairingDuty(root: string, hasLiveActivityPushTokens: () => boolean) {
  if (process.env.OPENSCOUT_PAIRING_FIRST_DEVICE_DISCOVERY === "1") return true;
  const config = join(root, "config.json");
  if (existsSync(config)) {
    try {
      const settings = JSON.parse(readFileSync(config, "utf8"));
      if (settings?.firstDeviceDiscovery === true) return true;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return hasPendingPairingRequest(join(resolveOpenScoutHome(), "run"))
    || pairingTrustOwner(root).read().peers.length > 0
    || (existsSync(join(resolveOpenScoutSupportPaths().controlHome, "control-plane.sqlite"))
      && hasLiveActivityPushTokens());
}

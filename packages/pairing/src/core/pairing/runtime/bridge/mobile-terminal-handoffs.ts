// Terminal handoffs: other terminal apps a paired device may open for this
// host, besides Scout's own SSH and tmux terminal.
//
// The only one today is Rex. The operator turns it on with the `rex-handoff`
// setting on the host; until then the device hears nothing about Rex. Scout
// only observes Rex (see the runtime's Rex probe): it never starts a Rex
// server, changes Rex's settings, or grants a device access to it. Rex decides
// who can attach, so each handoff says how a device reaches it.

import { describeRexReach, readRexHostStatus, type RexHostStatus, type RexReach } from "@openscout/runtime/setup";
import { loadUserConfig, type OpenScoutUserConfig } from "@openscout/runtime/user-config";

export type MobileTerminalHandoff = {
  kind: "rex";
  /** Rex server version on the host. */
  version: string | null;
  /** Rex sessions on the host. They are Rex's, not Scout's tmux sessions. */
  sessions: number;
  /** How a device reaches the server, and who else can. */
  reach: RexReach;
  /** Rex's HTTPS address on the tailnet, to add this host in Rex on the device. */
  address: string | null;
};

export type MobileTerminalHandoffsResult = {
  handoffs: MobileTerminalHandoff[];
};

export function rexHandoffOffered(config: Pick<OpenScoutUserConfig, "rexHandoff">): boolean {
  return config.rexHandoff === "on";
}

/** Offer Rex only when the operator turned it on and a Rex server is running. */
export function buildMobileTerminalHandoffs(input: { offered: boolean; rex: RexHostStatus }): MobileTerminalHandoffsResult {
  const reach = describeRexReach(input.rex);
  if (!input.offered || !input.rex.server || !reach) return { handoffs: [] };
  return {
    handoffs: [{
      kind: "rex",
      version: input.rex.server.version,
      sessions: input.rex.server.sessions,
      reach,
      address: reach.via === "tailnet" ? input.rex.server.tailscale?.httpsUrl ?? null : null,
    }],
  };
}

export type MobileTerminalHandoffsDeps = {
  loadConfig: () => Pick<OpenScoutUserConfig, "rexHandoff">;
  readRex: () => Promise<RexHostStatus>;
};

const defaultDeps: MobileTerminalHandoffsDeps = {
  loadConfig: () => loadUserConfig(),
  readRex: () => readRexHostStatus(),
};

export async function readMobileTerminalHandoffs(
  deps: MobileTerminalHandoffsDeps = defaultDeps,
): Promise<MobileTerminalHandoffsResult> {
  const offered = rexHandoffOffered(deps.loadConfig());
  // Off means the device learns nothing about Rex, so don't even look.
  if (!offered) return { handoffs: [] };
  return buildMobileTerminalHandoffs({ offered, rex: await deps.readRex() });
}

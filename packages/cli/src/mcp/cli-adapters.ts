/**
 * Quarantined CLI-layer imports migrated intact from `scout-mcp.ts` during the
 * MCP modular registrar split.
 *
 * Keeping these remaining `mcp -> cli` command/formatter adapters behind one
 * explicit seam prevents registrars from growing new CLI-layer imports while
 * pure domain helpers live under `src/lib/`.
 */
export { renderObservedSessionBrief } from "../cli/commands/peek.ts";
export { readProviderUsage } from "../cli/commands/providers.ts";
export { renderObservedSessionFleetRadar } from "../cli/commands/radar.ts";

export function loadShowBriefModule(): Promise<typeof import("../cli/commands/show-brief.ts")> {
  return import("../cli/commands/show-brief.ts");
}

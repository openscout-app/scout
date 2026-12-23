/**
 * Quarantined CLI-layer imports migrated intact from `scout-mcp.ts` during the
 * MCP modular registrar split.
 *
 * Keeping these legacy `mcp -> cli` dependencies behind one explicit seam
 * prevents registrars from growing new CLI-layer imports while making every
 * remaining dependency visible in one place as helpers move under `src/lib/`.
 */
export { chatListeningRequest } from "../cli/commands/chat-listening.ts";
export { readBrokerDecisions, renderDecisionView } from "../cli/commands/decision.ts";
export { renderObservedSessionBrief } from "../cli/commands/peek.ts";
export { readProviderUsage } from "../cli/commands/providers.ts";
export { renderObservedSessionFleetRadar } from "../cli/commands/radar.ts";
export { prepareDecision, readDecisionFile } from "../cli/decision-file.ts";
export { readTaskCallbackFile, resolveMcpPromptBody } from "../cli/input-file.ts";
export { parseRadarSinceSeconds, resolveRadarProjectFilter } from "../cli/options.ts";
export {
  readNormalizedSession,
  readObservedSessionBrief,
  readObservedSessionFleetRadar,
  readObservedSessionRadar,
  readSessionRawSlice,
  type ReadNormalizedSessionOptions,
  type ReadObservedSessionBriefOptions,
  type ReadObservedSessionFleetRadarOptions,
  type ReadObservedSessionRadarOptions,
} from "../cli/runtime-read.ts";
export { readTaskImage } from "../cli/task-image.ts";

export function loadShowBriefModule(): Promise<typeof import("../cli/commands/show-brief.ts")> {
  return import("../cli/commands/show-brief.ts");
}

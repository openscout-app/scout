import {
  isDirectLocalAgentTransport,
  type DirectLocalAgentTransport,
} from "./harness-adapter/catalog-descriptors.js";

export { isDirectLocalAgentTransport, type DirectLocalAgentTransport };

export function isBrokerRunnableLocalAgentTransport(
  transport: string | null | undefined,
): boolean {
  // "ghostty" is only ever an attached live terminal; its delivery never spawns.
  return transport === "tmux" || transport === "ghostty" || transport === "rex" || isDirectLocalAgentTransport(transport);
}

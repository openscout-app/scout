import { deliverInPlace, type DeliverInPlaceDeps, type InPlaceDelivery } from "@openscout/runtime/harnesses";

import { loadScoutLiveSessionContext } from "./broker/transport.ts";
import { resolveScoutBrokerUrl } from "./broker/url.ts";

const IN_PLACE_REFUSALS: Record<string, string> = {
  session_ambiguous: "matches more than one live pane; specify the harness or exact Scout session id; nothing was sent",
  not_live: "isn't open in Herdr, Orca, tmux, a terminal tab, or a Claude session with the Scout channel on this machine; nothing was sent",
  busy: "is mid-run; use `codex queue --thread <id> --message ...`, --harness codex --draft, or queue with ask and wait for app release",
  activity_unknown: "has unverified activity; use --harness codex --draft instead of submitting",
  draft_unsupported: "does not support draft mode",
  session_blocked: "is waiting on a prompt in its terminal; answer that first, then send again",
  in_place_failed: "is open, but Scout couldn't type into it",
  scout_app_unavailable: "is open in the ChatGPT app; queue with `codex queue --thread <id> --message ...`, use --harness codex --draft to fill without sending, or open Scout Computer with Accessibility permission to submit",
  scout_app_accessibility: "is open in the ChatGPT app but Scout.app has no Accessibility permission; use --harness codex --draft and send manually",
};

export function renderInPlaceDelivery(sessionId: string, result: InPlaceDelivery): string {
  if (result.ok && result.delivered === "draft") return `draft filled for ${sessionId} in ${result.location}; not sent`;
  if (result.ok) return `sent to ${sessionId} in ${result.location}`;
  const reason = IN_PLACE_REFUSALS[result.code] ?? "couldn't be reached";
  const where = "location" in result ? ` (${result.location})` : "";
  const detail = "detail" in result ? `: ${result.detail}` : "";
  return `session ${sessionId} ${reason}${where}${detail}`;
}

/** A local broker can supply exact Scout-managed tmux addresses. */
export function deliverDirectSessionInput(
  env: NodeJS.ProcessEnv,
  input: Parameters<typeof deliverInPlace>[0],
  brokerUrl = resolveScoutBrokerUrl(),
  /** Test seam for surface probes; the broker read and own-session checks stay real. */
  probes: Omit<DeliverInPlaceDeps, "managedTmuxContext" | "ownSessionIds" | "ownTmuxPane"> = {},
): Promise<InPlaceDelivery> {
  // `env` is the caller's: the shared MCP server swaps in each session's own.
  const ownPane = env.TMUX_PANE?.trim();
  return deliverInPlace(input, {
    ...probes,
    ownSessionIds: [
      env.OPENSCOUT_SESSION_ID,
      env.CLAUDE_CODE_SESSION_ID,
      env.CLAUDE_SESSION_ID,
      env.CLAUDE_CODE_REMOTE_SESSION_ID,
      env.CODEX_THREAD_ID,
      env.OPENSCOUT_CODEX_THREAD_ID,
      env.ANTIGRAVITY_CONVERSATION_ID,
    ].flatMap((id) => (id?.trim() ? [id.trim()] : [])),
    ownTmuxPane: ownPane ? { target: ownPane, socketPath: env.TMUX?.split(",")[0]?.trim() || null } : null,
    managedTmuxContext: async () => {
      const url = new URL(brokerUrl);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return null;
      const live = await loadScoutLiveSessionContext(brokerUrl);
      return live && { nodeId: live.nodeId, snapshot: { endpoints: live.endpoints, flights: live.flights } };
    },
  });
}

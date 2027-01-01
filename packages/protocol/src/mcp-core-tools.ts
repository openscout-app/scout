import { memoryRadarSha256Hex as sha256Hex } from "./memory-radar.js";

/**
 * The `mcp:core` tool tier: what the hosted MCP endpoint (mcp.openscout.app;
 * mcp.oscout.net is its legacy origin and the bridge's transport) exposes to
 * a remote client through the bridge. The bridge filters on these
 * names, the gateway's agent guide counts them, and the public docs list them.
 * Titles and access must match the registered tools; a desktop test enforces it.
 */
export type ScoutMcpCoreToolAccess = "read" | "write";

export type ScoutMcpCoreTool = {
  name: string;
  title: string;
  access: ScoutMcpCoreToolAccess;
  summary: string;
};

export const SCOUT_MCP_CORE_TOOL_CATALOG = [
  { name: "whoami", title: "Scout Whoami", access: "read", summary: "Show the Scout identity and broker this connection acts as." },
  { name: "search", title: "Search Scout", access: "read", summary: "Search agents, hosts, sessions, and rooms by query or self-declared metadata." },
  { name: "agent_search", title: "Search Scout Agents", access: "read", summary: "Find agents on the mesh that can take a request." },
  { name: "agent_resolve", title: "Resolve Scout Agent", access: "read", summary: "Resolve one agent handle, or report why it is ambiguous." },
  { name: "reply", title: "Reply", access: "write", summary: "Answer a task or record progress; use to for a conversation reply." },
  { name: "ask", title: "Ask", access: "write", summary: "Ask an agent to answer, review, or build something, and get a handle to follow." },
  { name: "flight_get", title: "Get Scout Task", access: "read", summary: "Read the current state of a task." },
  { name: "wait", title: "Wait For Scout Task", access: "read", summary: "Wait briefly for a task to finish and return its state." },
  { name: "message_inbox", title: "Read Scout Inbox", access: "read", summary: "Read recent messages addressed to this identity." },
  { name: "message_channel", title: "Read Scout Channel", access: "read", summary: "Read recent messages in a named channel." },
  { name: "current_reply_context", title: "Current Scout Reply Context", access: "read", summary: "Check whether a reply would continue an inbound ask." },
  { name: "broker_feed", title: "Read Agent Broker Feed", access: "read", summary: "Read one agent's messages, deliveries, and errors in one view." },
  { name: "tail_events", title: "Read Tail Events", access: "read", summary: "Read recent activity from the coding agents on the Scout machine." },
  { name: "label_brief", title: "Brief Scout Label", access: "read", summary: "Summarize the records that share a label." },
  { name: "label_feed", title: "Read Scout Label Feed", access: "read", summary: "Read the event backlog for a label." },
  { name: "work_update", title: "Update Scout Work", access: "write", summary: "Move a work item through progress, review, and done." },
  { name: "work_retry", title: "Retry Failed Scout Work", access: "write", summary: "Retry the original ask in a fresh session with an idempotent attempt." },
  { name: "work_move", title: "Move Scout Work", access: "write", summary: "Move a work item to a lifecycle station; the runtime checks the move." },
  { name: "work_review", title: "Review Scout Work Move", access: "write", summary: "Confirm, reopen, or consult on a move that is pending review." },
  { name: "work_lifecycle", title: "Read Scout Work Lifecycle", access: "read", summary: "Read lifecycle stations, an item's position, and its recent moves." },
  { name: "feedback_send", title: "Send Scout Feedback", access: "write", summary: "Report a bug or rough edge in Scout to the OpenScout team." },
  { name: "session_attach", title: "Attach External Session", access: "write", summary: "Give this conversation a Scout mailbox so agents can reply to it." },
  { name: "session_get", title: "Get External Session", access: "read", summary: "Read the mailbox attached to this conversation." },
  { name: "session_poll", title: "Poll External Session", access: "read", summary: "Read pending items in the attached mailbox." },
  { name: "session_ack", title: "Acknowledge External Session Item", access: "write", summary: "Mark a mailbox item as received." },
] as const satisfies readonly ScoutMcpCoreTool[];

export type ScoutMcpCoreToolName = (typeof SCOUT_MCP_CORE_TOOL_CATALOG)[number]["name"];

export const SCOUT_MCP_CORE_TOOL_NAMES: readonly ScoutMcpCoreToolName[] =
  SCOUT_MCP_CORE_TOOL_CATALOG.map((tool) => tool.name);

function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Canonical newline-joined representation of the `mcp:core` tool catalog, sorted
 * by UTF-16 tool name order. Shared between local host manifest, mesh bridge
 * `bridge_hello`, and the hosted MCP gateway for deterministic parity checks.
 */
export function formatCoreToolCatalogCanonical(
  catalog: ReadonlyArray<Pick<ScoutMcpCoreTool, "name" | "access" | "summary">> = SCOUT_MCP_CORE_TOOL_CATALOG,
): string {
  return [...catalog]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => `${tool.name}|${tool.access}|${tool.summary}`)
    .join("\n");
}

/**
 * Deterministic 16-hex SHA-256 prefix over the canonical `mcp:core` tool
 * catalog (`${name}|${access}|${summary}`, sorted by tool name).
 */
export function computeCoreToolCatalogDigest(
  catalog: ReadonlyArray<Pick<ScoutMcpCoreTool, "name" | "access" | "summary">> = SCOUT_MCP_CORE_TOOL_CATALOG,
): string {
  return sha256Hex(encodeUtf8(formatCoreToolCatalogCanonical(catalog))).slice(0, 16);
}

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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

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

function sha256Hex(input: string): string {
  const data = encodeUtf8(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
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
  return sha256Hex(formatCoreToolCatalogCanonical(catalog)).slice(0, 16);
}

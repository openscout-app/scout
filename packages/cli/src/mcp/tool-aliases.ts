/**
 * Silent legacy tool names for the `scout` MCP server.
 *
 * `tools/list` advertises only canonical names. A `tools/call` that names a
 * legacy alias (`SCOUT_MCP_TOOL_ALIASES`) runs the canonical tool, but only
 * when the active profile registered that tool: an alias never reaches a tool
 * the profile leaves out. A name that is neither registered nor an alias of a
 * registered tool goes to the SDK unchanged and fails there as before.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SCOUT_MCP_TOOL_ALIASES, resolveCanonicalMcpToolName } from "@openscout/protocol";

type RequestHandler = (request: unknown, extra: unknown) => unknown;

/** SDK internals this module relies on. Checked at install time so a change fails loudly. */
type McpServerInternals = { _registeredTools?: Record<string, unknown> };
type ProtocolInternals = { _requestHandlers?: Map<string, RequestHandler> };

export function installScoutMcpToolAliases(
  server: McpServer,
  options: {
    includes: (tool: string) => boolean;
    aliases?: Readonly<Record<string, string>>;
  },
): void {
  const aliases = options.aliases ?? SCOUT_MCP_TOOL_ALIASES;
  const registered = (server as unknown as McpServerInternals)._registeredTools;
  const handlers = (server.server as unknown as ProtocolInternals)._requestHandlers;
  if (!registered || typeof registered !== "object" || !(handlers instanceof Map)) {
    throw new Error("MCP SDK internals changed: cannot install Scout tool aliases");
  }
  const call = handlers.get("tools/call");
  // A profile with no tools has no call handler to wrap.
  if (!call) return;

  handlers.set("tools/call", (request, extra) => {
    const params = (request as { params?: { name?: unknown } } | undefined)?.params;
    const name = params?.name;
    if (typeof name !== "string" || Object.hasOwn(registered, name)) return call(request, extra);
    const canonical = resolveCanonicalMcpToolName(name, aliases);
    if (canonical === name || !Object.hasOwn(registered, canonical) || !options.includes(canonical)) {
      return call(request, extra);
    }
    return call({ ...(request as object), params: { ...params, name: canonical } }, extra);
  });
}

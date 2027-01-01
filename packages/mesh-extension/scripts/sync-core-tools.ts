/**
 * Refresh packages/mesh-extension/src/core-tools.json from the CLI's MCP server.
 * The HTTP adapter serves this catalog; its descriptions and input schemas must
 * match the stdio server's, with additionalProperties: false on every object
 * (the adapter rejects undeclared keys). Run after changing a core tool's
 * description or arguments:
 *   bun run --cwd packages/mesh-extension sync:core-tools
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SCOUT_MCP_CORE_TOOL_NAMES } from "@openscout/protocol";
import { createScoutMcpServer } from "../../cli/src/mcp/scout-mcp.ts";

function strict(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strict);
  if (value && typeof value === "object") {
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strict(item)])) as Record<string, unknown>;
    // Match the portable catalog's nullable union form across Zod versions.
    if (Array.isArray(result.type) && !Object.hasOwn(result, "anyOf")) {
      result.anyOf = result.type.map(type => ({ type }));
      delete result.type;
    }
    if (result.type === "object" && !Object.hasOwn(result, "additionalProperties")) result.additionalProperties = false;
    return result;
  }
  return value;
}

/** Key order is not a change. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  return value;
}

const path = join(import.meta.dir, "..", "src", "core-tools.json");
const catalog = JSON.parse(readFileSync(path, "utf8")) as Array<{ name: string; description?: string; inputSchema: unknown }>;
const server = createScoutMcpServer({ defaultCurrentDirectory: "/", env: {}, toolFilter: (name) => SCOUT_MCP_CORE_TOOL_NAMES.includes(name as never) });
const client = new Client({ name: "catalog-sync", version: "1" });
const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
try {
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const live = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  const changed: string[] = [];
  for (const entry of catalog) {
    const tool = live.get(entry.name);
    if (!tool) throw new Error(`${entry.name} is in the catalog but not served by the CLI`);
    const description = tool.description ?? "";
    const next = strict(tool.inputSchema);
    const drift = entry.description !== description || JSON.stringify(canonical(next)) !== JSON.stringify(canonical(entry.inputSchema));
    if (drift) { entry.description = description; entry.inputSchema = next; changed.push(entry.name); }
  }
  if (changed.length) writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(changed.length ? `updated: ${changed.join(", ")}` : "catalog already current");
} finally {
  await client.close();
  await server.close();
}

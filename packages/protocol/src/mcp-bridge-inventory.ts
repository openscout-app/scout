import { computeCoreToolCatalogDigest, SCOUT_MCP_CORE_TOOL_NAMES } from "./mcp-core-tools.js";

/** A bounded, read-only bridge query, outside the public MCP tool catalog. */
export const BRIDGE_INVENTORY_PATH = "/v1/mesh/bridge/inventory";
export const HOST_INVENTORY_SCHEMA = "scout.host.inventory/v2";
export const MAX_BRIDGE_FRAME_BYTES = 256 * 1024;
export const MAX_BRIDGE_INVENTORY_BYTES = 4096;

// Per-socket admission only. Never retain a result or a principal. Every
// subsequent read, including a retry after completion, must recheck consent.
export class BridgeInventoryWindow {
  private readonly active = new Set<string>();
  reserve(id: string) {
    if (this.active.has(id)) return "duplicate";
    if (this.active.size >= 4) return "busy";
    this.active.add(id);
    return "accepted";
  }
  release(id: string) { this.active.delete(id); }
}
export type McpCatalogStamp = { toolCount: number; digest: string };

// As in bridge_hello, the digest identifies the installed core definitions,
// while toolCount is the number of tools this bridge actually enables.
let catalog: McpCatalogStamp | undefined;
export function mcpCatalogStamp(enabled?: number): McpCatalogStamp {
  catalog ??= Object.freeze({ toolCount: SCOUT_MCP_CORE_TOOL_NAMES.length, digest: computeCoreToolCatalogDigest() });
  return enabled === undefined ? catalog : { toolCount: enabled, digest: catalog.digest };
}

export type HostInventorySummary = {
  schema: typeof HOST_INVENTORY_SCHEMA;
  summary: { identity: "consistent" | "legacy-conflict" | "unknown"; catalog: McpCatalogStamp };
  nextAction: "identity.legacy-conflict" | null;
};

export type BridgeInventory = {
  bridgeKind: "mesh-extension" | "cli";
  bridgeVersion: string;
  catalog: McpCatalogStamp;
  inventory: HostInventorySummary | null;
};

function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function stamp(raw: unknown, minimum = 1): McpCatalogStamp | null {
  const { toolCount, digest } = record(raw);
  if (typeof toolCount !== "number" || !Number.isSafeInteger(toolCount) || toolCount < minimum || toolCount > 4096
    || typeof digest !== "string" || !/^[a-f0-9]{16}$/.test(digest)) return null;
  return { toolCount, digest };
}

/** Project on both sides of the bridge. Never forward free-form findings, paths or commands. */
export function readHostInventorySummary(raw: unknown): HostInventorySummary | null {
  const input = record(raw);
  const summary = record(input.summary);
  const identity = summary.identity;
  const catalog = stamp(summary.catalog);
  if (input.schema !== HOST_INVENTORY_SCHEMA || !catalog
    || (identity !== "consistent" && identity !== "legacy-conflict" && identity !== "unknown")) return null;
  const nextAction = identity === "legacy-conflict" ? "identity.legacy-conflict" : null;
  if (input.nextAction !== nextAction) return null;
  return { schema: HOST_INVENTORY_SCHEMA, summary: { identity, catalog }, nextAction };
}

export function readBridgeInventory(raw: unknown): BridgeInventory | null {
  const { bridgeVersion, bridgeKind, inventory, catalog: rawStamp } = record(raw);
  const catalog = stamp(rawStamp, 0);
  if (typeof bridgeVersion !== "string" || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(bridgeVersion)
    || (bridgeKind !== "mesh-extension" && bridgeKind !== "cli") || !catalog) return null;
  return { bridgeKind, bridgeVersion, catalog, inventory: readHostInventorySummary(inventory) };
}

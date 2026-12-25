import { expect, test } from "bun:test";
import { mcpCatalogStamp, readBridgeInventory } from "./mcp-bridge-inventory.js";
import { computeCoreToolCatalogDigest, SCOUT_MCP_CORE_TOOL_NAMES } from "./mcp-core-tools.js";

test("inventory and bridge_hello report the same public catalog", () => {
  const catalog = mcpCatalogStamp();
  expect(catalog).toEqual({ toolCount: SCOUT_MCP_CORE_TOOL_NAMES.length, digest: computeCoreToolCatalogDigest() });
  const bridge = { bridgeKind: "cli", bridgeVersion: "1.2.3" };
  expect(readBridgeInventory({ ...bridge, catalog: { ...catalog, digest: "sensitive" } })).toBeNull();
  expect(readBridgeInventory({ ...bridge, catalog: { ...catalog, toolCount: -1 } })).toBeNull();
});

test("bridge inventory never carries arbitrary commands, identifiers or host fields", async () => {
  const catalog = await mcpCatalogStamp();
  const bridge = { bridgeKind: "cli" as const, bridgeVersion: "1.2.3", catalog };
  const inventory = { schema: "scout.host.inventory/v2", summary: { identity: "consistent", catalog }, nextAction: null } as const;
  expect(readBridgeInventory({ ...bridge, path: "private", inventory: { ...inventory, login: "private" } })).toEqual({ ...bridge, inventory });
  expect(readBridgeInventory({ ...bridge, inventory: { ...inventory, nextAction: "run arbitrary code" } })?.inventory).toBeNull();
  expect(readBridgeInventory({ ...bridge, bridgeVersion: "1.2.3-private" })).toBeNull();
});

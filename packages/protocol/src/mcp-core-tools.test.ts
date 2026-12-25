import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  SCOUT_MCP_CORE_TOOL_CATALOG,
  computeCoreToolCatalogDigest,
  formatCoreToolCatalogCanonical,
} from "./mcp-core-tools.js";

describe("computeCoreToolCatalogDigest", () => {
  test("matches the pinned cross-repo test vector and node:crypto SHA-256", () => {
    const canonical = formatCoreToolCatalogCanonical();
    const expected = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
    const actual = computeCoreToolCatalogDigest();
    expect(actual).toBe(expected);
    expect(actual).toBe("31783d595aa846f7");
  });

  test("is order-invariant across catalog permutations", () => {
    const reversed = [...SCOUT_MCP_CORE_TOOL_CATALOG].reverse();
    expect(computeCoreToolCatalogDigest(reversed)).toBe(computeCoreToolCatalogDigest());
  });

  test("changes when any tool name, access, or summary changes", () => {
    const baseline = computeCoreToolCatalogDigest();
    const mutatedSummary = SCOUT_MCP_CORE_TOOL_CATALOG.map((tool, index) =>
      index === 0 ? { ...tool, summary: `${tool.summary} (updated)` } : tool,
    );
    const mutatedAccess = SCOUT_MCP_CORE_TOOL_CATALOG.map((tool, index) =>
      index === 0 ? { ...tool, access: tool.access === "read" ? "write" as const : "read" as const } : tool,
    );
    expect(computeCoreToolCatalogDigest(mutatedSummary)).not.toBe(baseline);
    expect(computeCoreToolCatalogDigest(mutatedAccess)).not.toBe(baseline);
  });

  test("matches node:crypto for UTF-8 and multi-byte inputs", () => {
    const sample = [
      { name: "alpha", access: "read" as const, summary: "Read — café 🚀" },
      { name: "beta", access: "write" as const, summary: "Write" },
    ];
    const expected = createHash("sha256")
      .update(formatCoreToolCatalogCanonical(sample))
      .digest("hex")
      .slice(0, 16);
    expect(computeCoreToolCatalogDigest(sample)).toBe(expected);
  });
});

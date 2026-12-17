import { describe, expect, test } from "bun:test";

import { SCOUT_MCP_CORE_TOOL_NAMES } from "./mcp-core-tools.js";
import {
  SCOUT_MCP_APP_BACKING_TOOLS,
  SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
  SCOUT_MCP_LOCAL_LEAN_TOOLS,
  SCOUT_MCP_LOCAL_OPTIONAL_TOOLS,
  SCOUT_MCP_MODEL_TOOL_NAMES,
} from "./mcp-local-tools.js";
import {
  SCOUT_CHANNEL_MCP_TOOL_ALIASES,
  SCOUT_MCP_BLESSED_BARE_VERBS,
  SCOUT_MCP_TOOL_ALIASES,
  findMcpToolAliasViolations,
  findMcpToolNamingViolations,
  listMcpToolAliasesFor,
  resolveCanonicalMcpToolName,
} from "./mcp-tool-naming.js";

describe("MCP tool naming canon", () => {
  test("every model-facing tool on the scout server follows the canon", () => {
    expect(findMcpToolNamingViolations(SCOUT_MCP_MODEL_TOOL_NAMES)).toEqual([]);
  });

  test("the model-facing list covers every profile list and the hosted core tier", () => {
    const model = new Set(SCOUT_MCP_MODEL_TOOL_NAMES);
    for (const list of [
      SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
      SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
      SCOUT_MCP_LOCAL_LEAN_TOOLS,
      SCOUT_MCP_LOCAL_OPTIONAL_TOOLS,
      SCOUT_MCP_CORE_TOOL_NAMES,
    ]) {
      expect(list.filter((name) => !model.has(name))).toEqual([]);
    }
    // App-only tools are not model-facing.
    for (const tool of SCOUT_MCP_APP_BACKING_TOOLS) expect(model.has(tool)).toBe(false);
    // The default profile is the coordination, computer and app-only lists.
    expect(SCOUT_MCP_LOCAL_DEFAULT_TOOLS.filter((name) => !model.has(name)))
      .toEqual([...SCOUT_MCP_APP_BACKING_TOOLS]);
  });

  test("the lean profile is the six one-word CLI verbs", () => {
    expect([...SCOUT_MCP_LOCAL_LEAN_TOOLS]).toEqual(["ask", "reply", "wait", "show", "execute", "query"]);
    for (const tool of SCOUT_MCP_LOCAL_LEAN_TOOLS) {
      expect(SCOUT_MCP_BLESSED_BARE_VERBS as readonly string[]).toContain(tool);
    }
  });

  test("scua_* stays the Computer Use namespace", () => {
    expect(SCOUT_MCP_LOCAL_COMPUTER_TOOLS).toHaveLength(34);
    for (const tool of SCOUT_MCP_LOCAL_COMPUTER_TOOLS) expect(tool.startsWith("scua_")).toBe(true);
    const outside = SCOUT_MCP_MODEL_TOOL_NAMES.filter(
      (name) => name.startsWith("scua_") && !(SCOUT_MCP_LOCAL_COMPUTER_TOOLS as readonly string[]).includes(name),
    );
    expect(outside).toEqual([]);
  });

  test("app-only backing tools keep their wire names for built MCP App bundles", () => {
    for (const tool of SCOUT_MCP_APP_BACKING_TOOLS) {
      expect(tool.startsWith("scout_")).toBe(true);
      expect(Object.hasOwn(SCOUT_MCP_TOOL_ALIASES, tool)).toBe(false);
    }
  });

  test("the checker refuses a scout_ prefix", () => {
    expect(findMcpToolNamingViolations(["ask", "scout_query"])).toEqual([
      "scout_query: model-facing tools do not start with scout_",
    ]);
  });

  test("the checker refuses a one-word tool outside the blessed bare verbs", () => {
    expect(findMcpToolNamingViolations(["ask", "fetch"])).toEqual([
      "fetch: one-word tools must be a blessed bare verb",
    ]);
  });

  test("the checker refuses singular and plural prefixes for one domain", () => {
    expect(findMcpToolNamingViolations(["session_peek", "sessions_radar"])).toEqual([
      "session_* and sessions_*: one singular domain prefix per domain",
    ]);
    expect(findMcpToolNamingViolations(["memory_get", "memories_list"])).toEqual([
      "memory_* and memories_*: one singular domain prefix per domain",
    ]);
    expect(findMcpToolNamingViolations(["alias_set", "aliases_list"])).toEqual([
      "alias_* and aliases_*: one singular domain prefix per domain",
    ]);
  });
});

describe("MCP tool aliases", () => {
  test("every alias points at a canonical tool, never collides, and never chains", () => {
    expect(findMcpToolAliasViolations(SCOUT_MCP_MODEL_TOOL_NAMES, SCOUT_MCP_TOOL_ALIASES)).toEqual([]);
    expect(findMcpToolAliasViolations(["reply", "send"], SCOUT_CHANNEL_MCP_TOOL_ALIASES)).toEqual([]);
  });

  test("the alias checker reports a missing target, a collision, and a cycle", () => {
    expect(findMcpToolAliasViolations(["ask", "wait"], { scout_ask: "ask_v2" })).toEqual([
      "scout_ask -> ask_v2: alias target is not a canonical tool",
    ]);
    expect(findMcpToolAliasViolations(["ask", "wait"], { wait: "ask" })).toEqual([
      "wait: alias collides with a canonical tool",
    ]);
    expect(findMcpToolAliasViolations(["ask"], { a_b: "c_d", c_d: "a_b" })).toEqual([
      "a_b -> c_d: alias targets another alias (chain or cycle)",
      "a_b -> c_d: alias target is not a canonical tool",
      "c_d -> a_b: alias targets another alias (chain or cycle)",
      "c_d -> a_b: alias target is not a canonical tool",
    ]);
  });

  test("resolves legacy names and leaves canonical and unknown names alone", () => {
    expect(resolveCanonicalMcpToolName("scout_query")).toBe("query");
    expect(resolveCanonicalMcpToolName("invocations_wait")).toBe("wait");
    expect(resolveCanonicalMcpToolName("invocations_get")).toBe("flight_get");
    expect(resolveCanonicalMcpToolName("agents_search")).toBe("agent_search");
    expect(resolveCanonicalMcpToolName("sessions_radar")).toBe("session_radar");
    expect(resolveCanonicalMcpToolName("scout_board_read")).toBe("board_read");
    expect(resolveCanonicalMcpToolName("scout_artifacts")).toBe("artifact_view");
    expect(resolveCanonicalMcpToolName("query")).toBe("query");
    expect(resolveCanonicalMcpToolName("not_a_tool")).toBe("not_a_tool");
    expect(resolveCanonicalMcpToolName("toString")).toBe("toString");
    expect(resolveCanonicalMcpToolName("scout_send", SCOUT_CHANNEL_MCP_TOOL_ALIASES)).toBe("send");
    expect(listMcpToolAliasesFor("wait")).toEqual(["invocations_wait"]);
  });
});

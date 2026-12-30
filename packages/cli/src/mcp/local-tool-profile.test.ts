import { describe, expect, test } from "bun:test";
import {
  SCOUT_MCP_APP_BACKING_TOOLS,
  SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
  SCOUT_MCP_LOCAL_LEAN_TOOLS,
} from "@openscout/protocol";
import {
  buildScoutQueryDescription,
  COMPUTER_PROFILE_TOOLS,
  COORDINATION_PROFILE_TOOLS,
  describeLocalMcpProfile,
  LEAN_PROFILE_TOOLS,
  resolveLocalMcpProfile,
} from "./local-tool-profile.ts";

describe("local MCP profiles", () => {
  test("computer profile on its own includes every scua_ tool and nothing else", () => {
    const profile = resolveLocalMcpProfile("computer");
    expect(profile.name).toBe("computer");
    expect(COMPUTER_PROFILE_TOOLS).toEqual([...SCOUT_MCP_LOCAL_COMPUTER_TOOLS]);
    expect(COMPUTER_PROFILE_TOOLS.length).toBeGreaterThan(10);
    for (const tool of COMPUTER_PROFILE_TOOLS) expect(profile.includes(tool)).toBe(true);
    for (const tool of ["scua_act", "scua_drive_begin", "scua_browser_open", "scua_wm_place"]) {
      expect(profile.includes(tool)).toBe(true);
    }
    for (const tool of ["ask", "whoami", "agent_search", "where", "chat_post", "scout_flight_tail"]) {
      expect(profile.includes(tool)).toBe(false);
    }
  });

  test("coordination profile includes coordination + app backing tools without scua_*", () => {
    const profile = resolveLocalMcpProfile("coordination");
    expect(profile.name).toBe("coordination");
    expect(COORDINATION_PROFILE_TOOLS).toEqual([
      ...SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
      ...SCOUT_MCP_APP_BACKING_TOOLS,
    ]);
    for (const tool of SCOUT_MCP_LOCAL_COORDINATION_TOOLS) expect(profile.includes(tool)).toBe(true);
    for (const tool of SCOUT_MCP_APP_BACKING_TOOLS) expect(profile.includes(tool)).toBe(true);
    for (const tool of SCOUT_MCP_LOCAL_COMPUTER_TOOLS) expect(profile.includes(tool)).toBe(false);
    expect(profile.includes("query")).toBe(false);
  });

  test("computer composes cleanly with coordination, default, and optional groups", () => {
    const coordComp = resolveLocalMcpProfile("computer,coordination");
    expect(coordComp.name).toBe("coordination,computer");
    for (const tool of SCOUT_MCP_LOCAL_DEFAULT_TOOLS) expect(coordComp.includes(tool)).toBe(true);
    expect(coordComp.includes("query")).toBe(false);

    const coordQuery = resolveLocalMcpProfile("coordination,query,git");
    expect(coordQuery.name).toBe("coordination,git,query");
    expect(coordQuery.includes("ask")).toBe(true);
    expect(coordQuery.includes("query")).toBe(true);
    expect(coordQuery.includes("diff_read")).toBe(true);
    expect(coordQuery.includes("scua_act")).toBe(false);

    const compQuery = resolveLocalMcpProfile("computer,query");
    expect(compQuery.name).toBe("computer,query");
    expect(compQuery.includes("scua_act")).toBe(true);
    expect(compQuery.includes("query")).toBe(true);
    expect(compQuery.includes("ask")).toBe(false);

    const defaultComp = resolveLocalMcpProfile("default,computer");
    expect(defaultComp.name).toBe("default");
    for (const tool of SCOUT_MCP_LOCAL_DEFAULT_TOOLS) expect(defaultComp.includes(tool)).toBe(true);
  });

  test("rejects conflicting, empty, or invalid profile combinations", () => {
    expect(() => resolveLocalMcpProfile("default,coordination")).toThrow(/Cannot combine default and coordination/);
    expect(() => resolveLocalMcpProfile("full,coordination")).toThrow(/on its own/);
    expect(() => resolveLocalMcpProfile("full,computer")).toThrow(/on its own/);
    expect(() => resolveLocalMcpProfile("")).toThrow(/non-empty/);
    expect(() => resolveLocalMcpProfile("coordination,")).toThrow(/non-empty/);
    expect(() => resolveLocalMcpProfile("coordination,bogus")).toThrow(/Invalid MCP profile/);
  });

  test("local checkpoints follow coordination and remain available with either optional task or app tools", () => {
    for (const name of ["default", "coordination", "codex", "lean,tasks", "lean,apps", "full"]) {
      expect(resolveLocalMcpProfile(name).includes("checkpoint_review")).toBe(true);
    }
    for (const name of ["lean", "computer"]) expect(resolveLocalMcpProfile(name).includes("checkpoint_review")).toBe(false);
  });

  test("default and full profiles preserve existing behavior", () => {
    expect(resolveLocalMcpProfile("default").includes("ask")).toBe(true);
    expect(resolveLocalMcpProfile("default").includes("scua_act")).toBe(true);
    expect(resolveLocalMcpProfile("full").includes("anything")).toBe(true);
    // Bare `query` keeps default,query canonical semantics intact.
    const bareQuery = resolveLocalMcpProfile("query");
    expect(bareQuery.name).toBe("query");
    expect(bareQuery.includes("ask")).toBe(true);
    expect(bareQuery.includes("query")).toBe(true);
    expect(bareQuery.includes("scua_act")).toBe(true);
  });

  test("lean profile exposes 6 tools, derives full read-only queryGrants, composes cleanly, and generates byte-stable grant-accurate descriptions", () => {
    const lean = resolveLocalMcpProfile("lean");
    expect(lean.name).toBe("lean");
    expect(LEAN_PROFILE_TOOLS).toEqual([...SCOUT_MCP_LOCAL_LEAN_TOOLS]);
    expect(LEAN_PROFILE_TOOLS).toEqual(["ask", "reply", "wait", "show", "execute", "query"]);
    for (const tool of LEAN_PROFILE_TOOLS) expect(lean.includes(tool)).toBe(true);
    for (const hidden of ["whoami", "agent_search", "session_radar", "flight_get", "providers", "scua_act"]) {
      expect(lean.includes(hidden)).toBe(false);
    }
    for (const grant of ["whoami", "agents", "sessions", "flights", "providers", "address"] as const) {
      expect(lean.queryGrants(grant)).toBe(true);
    }

    const leanGit = resolveLocalMcpProfile("lean,git");
    expect(leanGit.name).toBe("lean,git");
    expect(leanGit.includes("ask")).toBe(true);
    expect(leanGit.includes("diff_read")).toBe(true);
    expect(leanGit.includes("scua_act")).toBe(false);

    const leanComp = resolveLocalMcpProfile("computer,lean");
    expect(leanComp.name).toBe("lean,computer");
    expect(leanComp.includes("ask")).toBe(true);
    expect(leanComp.includes("scua_act")).toBe(true);
    expect(leanComp.includes("agent_search")).toBe(false);

    expect(() => resolveLocalMcpProfile("lean,default")).toThrow(/Cannot combine lean/);
    expect(() => resolveLocalMcpProfile("lean,coordination")).toThrow(/Cannot combine lean/);

    // Byte-stable description with grant-accurate Promise.all example.
    const leanDesc1 = buildScoutQueryDescription(lean.queryGrants);
    const leanDesc2 = buildScoutQueryDescription(lean.queryGrants);
    expect(leanDesc1).toBe(leanDesc2);
    expect(leanDesc1).toContain("Promise.all([scout.agents(");
    expect(leanDesc1).toContain("`{}`");

    // computer,query lacks agents/sessions grants -> description example must NOT cite scout.agents().
    const compQuery = resolveLocalMcpProfile("computer,query");
    expect(compQuery.queryGrants("agents")).toBe(false);
    expect(compQuery.queryGrants("address")).toBe(true);
    const compDesc = buildScoutQueryDescription(compQuery.queryGrants);
    expect(compDesc).not.toContain("scout.agents(");
    expect(compDesc).toContain("scout.address.list()");

    // whoami-only grant must NOT emit ungranted scout.address.list() in example.
    const whoamiOnlyDesc = buildScoutQueryDescription((grant) => grant === "whoami");
    expect(whoamiOnlyDesc).toContain("grants: whoami");
    expect(whoamiOnlyDesc).toContain("scout.whoami()");
    expect(whoamiOnlyDesc).not.toContain("scout.address.list()");
  });

  test("tasks compositions include app-only scout_board_snapshot while standalone lean stays at 6 tools", () => {
    const lean = describeLocalMcpProfile("lean", {});
    expect(lean.toolCount).toBe(SCOUT_MCP_LOCAL_LEAN_TOOLS.length);
    expect(lean.tools).toEqual(["ask", "execute", "query", "reply", "show", "wait"]);
    expect(lean.tools).not.toContain("scout_board_snapshot");
    const leanBase = lean.baseProfiles.find((entry) => entry.name === "lean");
    expect(leanBase?.toolCount).toBe(SCOUT_MCP_LOCAL_LEAN_TOOLS.length);
    expect(leanBase?.summary).toContain(`${SCOUT_MCP_LOCAL_LEAN_TOOLS.length}-tool`);
    for (const tool of SCOUT_MCP_LOCAL_LEAN_TOOLS) {
      expect(leanBase?.summary).toContain(tool);
    }

    for (const profileName of ["lean,tasks", "lean,apps,tasks", "lean,board,tasks"]) {
      const resolved = resolveLocalMcpProfile(profileName);
      expect(resolved.includes("board_read")).toBe(true);
      expect(resolved.includes("scout_board_snapshot")).toBe(true);
      const described = describeLocalMcpProfile(profileName, {});
      expect(described.tools).toContain("board_read");
      expect(described.tools).toContain("scout_board_snapshot");
    }
  });
});

test("the lightweight board profile matches the standalone Board registrar", async () => {
  const { buildTools } = await import("@openscout/board-app/tools");
  const { LOCAL_MCP_TOOL_GROUPS } = await import("./local-tool-profile.ts");
  const names: readonly string[] = LOCAL_MCP_TOOL_GROUPS.board;
  expect(names).toEqual(buildTools().map(tool => tool.name));
});

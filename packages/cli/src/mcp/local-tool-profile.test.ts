import { describe, expect, test } from "bun:test";
import {
  SCOUT_MCP_APP_BACKING_TOOLS,
  SCOUT_MCP_LOCAL_COMPUTER_TOOLS,
  SCOUT_MCP_LOCAL_COORDINATION_TOOLS,
  SCOUT_MCP_LOCAL_DEFAULT_TOOLS,
} from "@openscout/protocol";
import {
  COMPUTER_PROFILE_TOOLS,
  COORDINATION_PROFILE_TOOLS,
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
    for (const tool of ["ask", "whoami", "agents_search", "where", "chat_post", "scout_flight_tail"]) {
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
    expect(profile.includes("scout_query")).toBe(false);
  });

  test("computer composes cleanly with coordination, default, and optional groups", () => {
    const coordComp = resolveLocalMcpProfile("computer,coordination");
    expect(coordComp.name).toBe("coordination,computer");
    for (const tool of SCOUT_MCP_LOCAL_DEFAULT_TOOLS) expect(coordComp.includes(tool)).toBe(true);
    expect(coordComp.includes("scout_query")).toBe(false);

    const coordQuery = resolveLocalMcpProfile("coordination,query,git");
    expect(coordQuery.name).toBe("coordination,git,query");
    expect(coordQuery.includes("ask")).toBe(true);
    expect(coordQuery.includes("scout_query")).toBe(true);
    expect(coordQuery.includes("diff_read")).toBe(true);
    expect(coordQuery.includes("scua_act")).toBe(false);

    const compQuery = resolveLocalMcpProfile("computer,query");
    expect(compQuery.name).toBe("computer,query");
    expect(compQuery.includes("scua_act")).toBe(true);
    expect(compQuery.includes("scout_query")).toBe(true);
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

  test("default and full profiles preserve existing behavior", () => {
    expect(resolveLocalMcpProfile("default").includes("ask")).toBe(true);
    expect(resolveLocalMcpProfile("default").includes("scua_act")).toBe(true);
    expect(resolveLocalMcpProfile("full").includes("anything")).toBe(true);
  });
});

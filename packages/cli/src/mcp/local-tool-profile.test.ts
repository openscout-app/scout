import { describe, expect, test } from "bun:test";
import { COMPUTER_PROFILE_TOOLS, SPINE_PROFILE_TOOLS, resolveLocalMcpProfile } from "./local-tool-profile.ts";

describe("computer profile", () => {
  test("includes every scua_ tool and nothing else", () => {
    const profile = resolveLocalMcpProfile("computer");
    expect(profile.name).toBe("computer");
    expect(COMPUTER_PROFILE_TOOLS.length).toBeGreaterThan(10);
    for (const tool of COMPUTER_PROFILE_TOOLS) expect(profile.includes(tool)).toBe(true);
    for (const tool of ["scua_act", "scua_drive_begin", "scua_browser_open", "scua_wm_place"]) {
      expect(profile.includes(tool)).toBe(true);
    }
    for (const tool of ["ask", "whoami", "agents_search", "where", "chat_post"]) {
      expect(profile.includes(tool)).toBe(false);
    }
  });

  test("must be used on its own", () => {
    expect(() => resolveLocalMcpProfile("computer,git")).toThrow(/on its own/);
    expect(() => resolveLocalMcpProfile("default,computer")).toThrow(/on its own/);
  });

  test("other profiles are unchanged", () => {
    expect(resolveLocalMcpProfile("default").includes("ask")).toBe(true);
    expect(resolveLocalMcpProfile("default").includes("scua_act")).toBe(true);
    expect(resolveLocalMcpProfile("full").includes("anything")).toBe(true);
  });
});

describe("spine profile", () => {
  test("serves ask, work and find and nothing else", () => {
    const profile = resolveLocalMcpProfile("spine");
    expect(profile.name).toBe("spine");
    expect(profile.spine).toBe(true);
    for (const tool of SPINE_PROFILE_TOOLS) expect(profile.includes(tool)).toBe(true);
    for (const tool of ["whoami", "reply", "work_move", "invocations_wait", "scua_act"]) {
      expect(profile.includes(tool)).toBe(false);
    }
  });

  test("must be used on its own", () => {
    expect(() => resolveLocalMcpProfile("spine,git")).toThrow(/on its own/);
  });

  test("no other profile is a spine", () => {
    for (const name of ["default", "full", "computer", "git,work"]) {
      expect(resolveLocalMcpProfile(name).spine).toBeFalsy();
    }
  });
});

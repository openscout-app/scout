import { describe, expect, test } from "bun:test";

import { parseChainArgs, parseDuration, parseSince, renderChainGrant, renderPermissionsCommandHelp, renderRules } from "./permissions.ts";

describe("permissions CLI", () => {
  test("help documents advise alongside log, stats, rules, and dry-run", () => {
    const help = renderPermissionsCommandHelp();
    expect(help).toContain("scout permissions advise");
    expect(help).toContain("--min-asks");
    expect(help).toContain("Prong A");
    expect(help).toContain("Prong B");
  });

  test("parseSince handles relative windows", () => {
    const now = 1_800_000_000_000;
    expect(parseSince("14d", now)).toBe(now - 14 * 86_400_000);
    expect(parseSince("12h", now)).toBe(now - 12 * 3_600_000);
    expect(parseSince("30m", now)).toBe(now - 30 * 60_000);
  });

  test("the rules view ends with what to check and how to fix it, and reads an older runtime", () => {
    const view = { path: "/policy.json", defaultMode: "auto", precedence: "Deny beats ask.", scopes: [] };
    expect(renderRules({ ...view, diagnostics: [{ scope: "project:/work/app", message: "Asks for everything.", fix: "Delete the grant." }] }))
      .toBe("/policy.json\nDeny beats ask.\n\ncheck these:\n  project:/work/app  Asks for everything.\n    Delete the grant.");
    expect(renderRules(view)).toBe("/policy.json\nDeny beats ask.");
  });
});

describe("permissions chain CLI", () => {
  test("lists by default and reads grant, revoke and stop", () => {
    expect(parseChainArgs([])).toEqual({ action: "list" });
    expect(parseChainArgs(["list", "--json"])).toEqual({ action: "list" });
    expect(parseChainArgs(["grant", "lead"])).toEqual({ action: "grant", agent: "lead", outliveSession: false });
    expect(parseChainArgs(["grant", "@lead", "--level", "unattended", "--for=4h", "--outlive-session"]))
      .toEqual({ action: "grant", agent: "@lead", level: "unattended", forMs: 4 * 3_600_000, outliveSession: true });
    expect(parseChainArgs(["revoke", "chain-1"])).toEqual({ action: "revoke", id: "chain-1" });
    expect(parseChainArgs(["stop", "chain-1"])).toEqual({ action: "stop", id: "chain-1" });
  });

  test("refuses what it cannot read", () => {
    expect(() => parseChainArgs(["grant"])).toThrow("needs the orchestrator");
    expect(() => parseChainArgs(["grant", "lead", "--level", "ask"])).toThrow("--level must be");
    expect(() => parseChainArgs(["grant", "a", "b"])).toThrow("one agent or session");
    expect(() => parseChainArgs(["stop"])).toThrow("needs one grant id");
    expect(() => parseChainArgs(["pause", "chain-1"])).toThrow("unknown permissions chain command");
    expect(() => parseDuration("4 hours")).toThrow("--for needs");
    expect(() => parseDuration("0h")).toThrow("--for needs");
  });

  test("shows who answers for a grant and what bounds it", () => {
    const text = renderChainGrant({
      id: "chain-1", agentId: "lead", level: "workspace", grantedBy: "operator", grantedAt: Date.UTC(2026, 11, 15, 9, 30),
      sessionId: "sess-1", active: true, members: ["lead", "builder"],
    });
    expect(text).toContain("granted by operator 2026-12-15 09:30  (active)");
    expect(text).toContain("ends with session sess-1");
    expect(text).toContain("chain now: lead, builder");
    expect(renderChainGrant({ id: "c", agentId: "lead", level: "workspace", grantedBy: "operator", grantedAt: 0, active: false, endedReason: "expired" }))
      .toContain("(ended: expired)");
  });
});

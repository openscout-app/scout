import { describe, expect, test } from "bun:test";

import { parseChainArgs, parseDuration, parseSince, renderChainGrant, renderMode, renderPermissionsCommandHelp, renderRules } from "./permissions.ts";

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

  test("the rules view says when there is no file, when it is invalid, what caps it, and which rules are Scout's own", () => {
    const view = { path: "/policy.json", defaultMode: "default", precedence: "Deny beats ask.", scopes: [] };
    expect(renderRules({ ...view, status: "missing" })).toContain("No policy file. Scout forwards what each harness asks, and denies nothing.");
    expect(renderRules({ ...view, status: "invalid", error: "it is not valid JSON" })).toContain("INVALID: it is not valid JSON. Every request comes to you until it is fixed.");
    expect(renderRules({ ...view, status: "ok", ceiling: "workspace" })).toContain("ceiling workspace: no grant, chain or Turbo goes past it");
    const rule = (name: string, builtin: boolean) => ({ allow: [], deny: [], ask: [{ rule: name, builtin }] });
    const scopes = [
      { scope: "policy", mode: "default", lists: rule("Bash(make ship:*)", false) },
      { scope: "scout-safety", mode: "default", lists: rule("Bash(make drop:*)", true) },
    ];
    expect(renderRules({ ...view, scopes })).toContain("  ask    Bash(make ship:*)\n");
    expect(renderRules({ ...view, scopes })).toContain("  ask    Bash(make drop:*)  (Scout safety hold)");
  });

  test("the mode line says when a ceiling holds Turbo back, and when the file is invalid", () => {
    const path = "/policy.json";
    expect(renderMode({ mode: "default", path })).toBe("mode default (Turbo off)  /policy.json");
    expect(renderMode({ mode: "auto", path })).toBe("mode auto (Turbo on)  /policy.json");
    expect(renderMode({ mode: "auto", path, ceiling: "workspace" })).toBe("mode auto (Turbo held back by ceiling workspace)  /policy.json");
    expect(renderMode({ mode: "auto", path, ceiling: "unattended" })).toBe("mode auto (Turbo on)  /policy.json\nceiling unattended");
    expect(renderMode({ mode: "default", path, error: "it is not valid JSON" })).toContain("INVALID: it is not valid JSON.");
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

import { describe, expect, test } from "bun:test";

import { parseSince, renderPermissionsCommandHelp } from "./permissions.ts";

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
});

import { describe, expect, test } from "bun:test";

import { formatScoutLastSeen, normalizeUnixTimestamp } from "./view.ts";

describe("broker view timestamp helpers", () => {
  test("normalizes second and millisecond payloads to Unix seconds", () => {
    expect(normalizeUnixTimestamp(1_700_000_000)).toBe(1_700_000_000);
    expect(normalizeUnixTimestamp(1_700_000_000_000)).toBe(1_700_000_000);
    expect(normalizeUnixTimestamp("1700000000000")).toBe(1_700_000_000);
  });

  test("keeps large legacy second payloads below the shared millisecond floor", () => {
    expect(normalizeUnixTimestamp(99_999_999_999)).toBe(99_999_999_999);
  });

  test("last seen is the clock alone today and carries its date on any other day", () => {
    const now = new Date(2026, 11, 10, 15, 0, 0).getTime();
    const earlierToday = new Date(2026, 11, 10, 9, 5, 7).getTime() / 1000;
    const yesterday = new Date(2026, 11, 9, 23, 59, 59).getTime() / 1000;
    const weeksAgo = new Date(2026, 10, 19, 14, 2, 11).getTime() / 1000;
    expect(formatScoutLastSeen(earlierToday, now)).toBe("09:05:07");
    expect(formatScoutLastSeen(yesterday, now)).toBe("2026-12-09 23:59:59");
    expect(formatScoutLastSeen(weeksAgo, now)).toBe("2026-11-19 14:02:11");
  });
});

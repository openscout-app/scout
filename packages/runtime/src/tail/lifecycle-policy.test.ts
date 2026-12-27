import { describe, expect, test } from "bun:test";
import {
  AGENTS_DIRECTORY_PAGE_SIZE,
  AGENTS_HOME_FEED_RECENT_REPLY_LIMIT,
  AGENTS_HOME_FEED_RECENT_WINDOW_MS,
  SESSION_ACTIVE_HORIZON_MS,
  TAIL_ALL_DISCOVERY_LIMIT,
  TAIL_ALL_DISCOVERY_WINDOW_MS,
  TAIL_DEEP_DISCOVERY_LIMIT,
  TAIL_DEEP_DISCOVERY_WINDOW_MS,
  TAIL_HOT_DISCOVERY_LIMIT,
  TAIL_HOT_DISCOVERY_WINDOW_MS,
  TAIL_SHALLOW_DISCOVERY_LIMIT,
  TAIL_SHALLOW_DISCOVERY_WINDOW_MS,
  WHO_DEFAULT_PAGE_LIMIT,
  classifyProjectedSessionLifecycle,
  passesTailDiscoveryWindow,
  resolveTailDiscoveryCutoffMs,
  resolveTailDiscoveryLimit,
  resolveTailDiscoveryWindowMs,
  sortAndBoundDiscoveredTranscripts,
} from "./lifecycle-policy.js";
import type { DiscoveredTranscript } from "./types.js";

function makeTranscript(
  sessionId: string,
  mtimeMs: number,
  overrides: Partial<DiscoveredTranscript> = {},
): DiscoveredTranscript {
  return {
    source: "antigravity",
    harness: "antigravity",
    sessionId,
    cwd: "/workspace/demo",
    project: "demo",
    path: `/tmp/${sessionId}/transcript.jsonl`,
    mtimeMs,
    sizeBytes: 128,
    ...overrides,
  };
}

describe("lifecycle-policy (AC-2)", () => {
  test("exports documented cross-harness constants with no 24h cliff on scope='all'", () => {
    expect(TAIL_HOT_DISCOVERY_WINDOW_MS).toBe(10 * 60_000);
    expect(TAIL_SHALLOW_DISCOVERY_WINDOW_MS).toBe(24 * 60 * 60_000);
    expect(TAIL_DEEP_DISCOVERY_WINDOW_MS).toBe(48 * 60 * 60_000);
    expect(TAIL_ALL_DISCOVERY_WINDOW_MS).toBeNull();
    expect(SESSION_ACTIVE_HORIZON_MS).toBe(72 * 60 * 60_000);

    expect(TAIL_HOT_DISCOVERY_LIMIT).toBe(96);
    expect(TAIL_SHALLOW_DISCOVERY_LIMIT).toBe(256);
    expect(TAIL_DEEP_DISCOVERY_LIMIT).toBe(512);
    expect(TAIL_ALL_DISCOVERY_LIMIT).toBe(1_024);
    expect(WHO_DEFAULT_PAGE_LIMIT).toBe(50);
    expect(AGENTS_DIRECTORY_PAGE_SIZE).toBe(100);
    expect(AGENTS_HOME_FEED_RECENT_REPLY_LIMIT).toBe(60);
    expect(AGENTS_HOME_FEED_RECENT_WINDOW_MS).toBe(24 * 60 * 60_000);

    const now = 1_800_000_000_000;
    expect(resolveTailDiscoveryWindowMs("all")).toBeNull();
    expect(resolveTailDiscoveryCutoffMs("all", { now })).toBe(0);
    expect(resolveTailDiscoveryLimit("all")).toBe(TAIL_ALL_DISCOVERY_LIMIT);
  });

  test("classifies Scout's opinionated 5-state lifecycle purely from projected disk/lock fields", () => {
    const now = 1_800_000_000_000;
    const veryOld = now - 30 * 24 * 60 * 60_000; // 30 days ago
    const withinHorizon = now - 12 * 60 * 60_000; // 12 hours ago

    expect(
      classifyProjectedSessionLifecycle({
        mtimeMs: veryOld,
        now,
        status: "busy",
        isOpen: false,
      }),
    ).toBe("in_turn");

    expect(
      classifyProjectedSessionLifecycle({
        mtimeMs: veryOld,
        now,
        status: "waiting",
        isOpen: false,
      }),
    ).toBe("waiting");

    expect(
      classifyProjectedSessionLifecycle({
        mtimeMs: veryOld,
        now,
        status: "idle",
        isOpen: true,
      }),
    ).toBe("open");

    expect(
      classifyProjectedSessionLifecycle({
        mtimeMs: withinHorizon,
        now,
        status: "idle",
        isOpen: false,
      }),
    ).toBe("idle");

    expect(
      classifyProjectedSessionLifecycle({
        mtimeMs: veryOld,
        now,
        status: "idle",
        isOpen: false,
      }),
    ).toBe("done");
  });

  test("exempts in_turn, waiting, and open sessions from time-window cutoffs and count eviction", () => {
    const now = 1_800_000_000_000;
    const hotWindow = resolveTailDiscoveryWindowMs("hot");
    const tenDaysOld = now - 10 * 24 * 60 * 60_000;

    // Closed 10-day-old session is excluded from hot window, included in 'all'
    expect(
      passesTailDiscoveryWindow({
        mtimeMs: tenDaysOld,
        windowMs: hotWindow,
        now,
        status: "idle",
        isOpen: false,
      }),
    ).toBe(false);
    expect(
      passesTailDiscoveryWindow({
        mtimeMs: tenDaysOld,
        windowMs: resolveTailDiscoveryWindowMs("all"),
        now,
        status: "idle",
        isOpen: false,
      }),
    ).toBe(true);

    // Open/waiting/busy 10-day-old sessions pass even the 10-minute hot cutoff
    for (const liveOverride of [
      { status: "busy" as const, isOpen: false },
      { status: "waiting" as const, isOpen: false },
      { status: "idle" as const, isOpen: true },
    ]) {
      expect(
        passesTailDiscoveryWindow({
          mtimeMs: tenDaysOld,
          windowMs: hotWindow,
          now,
          ...liveOverride,
        }),
      ).toBe(true);
    }

    // Count-cap immunity: 5 fresh idle closed sessions cannot evict 3 older live/open/waiting sessions
    const freshClosed = Array.from({ length: 5 }, (_, i) =>
      makeTranscript(`fresh-${i}`, now - i * 1_000, { status: "idle", isOpen: false }),
    );
    const olderLive = [
      makeTranscript("live-busy", tenDaysOld, { status: "busy", isOpen: false }),
      makeTranscript("live-waiting", tenDaysOld - 1_000, { status: "waiting", isOpen: false }),
      makeTranscript("live-open", tenDaysOld - 2_000, { status: "idle", isOpen: true }),
    ];

    const bounded = sortAndBoundDiscoveredTranscripts([...freshClosed, ...olderLive], 4);
    expect(bounded.map((row) => row.sessionId)).toEqual([
      "live-waiting",
      "live-busy",
      "live-open",
      "fresh-0",
    ]);
  });
});

import { describe, expect, test } from "bun:test";
import { __testing as tail, getTailDiscovery, ingestLiveTailEvent } from "./tail/service.js";

import type {
  RepoWatchPathHint,
  RepoWatchSnapshot,
  RepoWatchSnapshotOptions,
} from "./repo-watch/index.js";
import {
  BrokerRepoTailService,
  parsePositiveIntParam,
  parseTailLimit,
} from "./broker-repo-tail-service.js";
import type {
  DiscoverySnapshot,
  TailEvent,
  TailEventKind,
} from "./tail/index.js";

type BrokerSnapshot = {
  id: string;
};

function repoSnapshot(input: Partial<RepoWatchSnapshot> = {}): RepoWatchSnapshot {
  return {
    generatedAt: 1_000,
    projects: [],
    totals: {
      projects: 0,
      worktrees: 0,
      dirtyWorktrees: 0,
      conflictedWorktrees: 0,
      attentionWorktrees: 0,
      attachedAgents: 0,
      attachedSessions: 0,
    },
    warnings: [],
    ...input,
  };
}

function discoverySnapshot(): DiscoverySnapshot {
  return {
    generatedAt: 1_000,
    processes: [],
    transcripts: [],
    totals: {
      total: 0,
      scoutManaged: 0,
      hudsonManaged: 0,
      unattributed: 0,
      transcripts: 0,
    },
  };
}

function tailEvent(input: Partial<TailEvent> & { id: string; ts: number }): TailEvent {
  return {
    source: "codex",
    sessionId: "session-1",
    pid: 1,
    parentPid: null,
    project: "openscout",
    cwd: "/tmp/openscout",
    harness: "scout-managed",
    kind: "assistant",
    summary: input.id,
    ...input,
  };
}

function createHarness(input: {
  repoSnapshots?: RepoWatchSnapshot[];
  liveEvents?: TailEvent[];
  transcriptEvents?: TailEvent[];
  repoWatchReject?: Error;
  now?: number;
  tailRecentServeCacheTtlMs?: number;
  transcriptGate?: Promise<unknown>;
  getDiscovery?: typeof getTailDiscovery;
  sessionEvents?: TailEvent[];
} = {}) {
  const repoWatchCalls: RepoWatchSnapshotOptions[] = [];
  const warnings: string[] = [];
  let repoSnapshotIndex = 0;
  let liveLimit: number | null = null;
  let liveKinds: TailEventKind[] | undefined;
  let transcriptRequest: {
    limit: number;
    skipActiveGrace?: boolean;
    perTranscriptLineLimit?: number;
    kinds?: TailEventKind[];
    since?: number;
  } | null = null;
  let transcriptCallCount = 0;
  let nowValue = input.now ?? 100_000;
  const service = new BrokerRepoTailService<BrokerSnapshot>({
    // Fixture history must never start host discovery or race the next reader.
    subscribeTail: () => () => {},
    readBrokerSnapshot: async () => ({ id: "snapshot-1" }),
    async getRepoWatchSnapshot(options = {}) {
      repoWatchCalls.push(options);
      if (input.repoWatchReject) {
        throw input.repoWatchReject;
      }
      const snapshots = input.repoSnapshots ?? [repoSnapshot()];
      return snapshots[Math.min(repoSnapshotIndex++, snapshots.length - 1)] ?? repoSnapshot();
    },
    repoWatchHintsFromBrokerSnapshot: () => [{
      path: "/repo/from-broker",
      source: "agent",
      agentId: "agent-1",
    }],
    repoWatchHintsFromTailDiscovery: () => [{
      path: "/repo/from-tail",
      source: "tail-process",
      sessionId: "session-1",
    }],
    getTailDiscovery: input.getDiscovery ?? (async () => discoverySnapshot()),
    readRecentLiveEvents: async (limit, options) => {
      liveLimit = limit;
      liveKinds = options?.kinds;
      const kinds = options?.kinds ? new Set(options.kinds) : null;
      return (input.liveEvents ?? [])
        .filter((event) => !kinds || kinds.has(event.kind))
        .slice(-limit);
    },
    readRecentTranscriptEvents: async (limit, options) => {
      transcriptRequest = {
        limit,
        ...(options?.skipActiveGrace ? { skipActiveGrace: true } : {}),
        perTranscriptLineLimit: options?.perTranscriptLineLimit,
        ...(options?.kinds ? { kinds: options.kinds } : {}),
        ...(options?.since !== undefined ? { since: options.since } : {}),
      };
      if (input.transcriptGate) await input.transcriptGate;
      transcriptCallCount++;
      const kinds = options?.kinds ? new Set(options.kinds) : null;
      return (input.transcriptEvents ?? [])
        .filter((event) => !kinds || kinds.has(event.kind))
        .slice(0, limit);
    },
    readTailEventsForSession: async (sessionId, options) => {
      const events = (input.sessionEvents ?? []).filter((event) => event.sessionId === sessionId).slice(-(options?.limit ?? 500));
      return events.length ? {
        transcript: { source: "codex", transcriptPath: "/fixture/session.jsonl", sessionId, cwd: "/fixture", project: "fixture", harness: "scout-managed", mtimeMs: 1, size: 1 },
        events,
      } : null;
    },
    repoWatchServeCacheTtlMs: 60_000,
    repoWatchRehydrateAfterMs: 30_000,
    tailRecentServeCacheTtlMs: input.tailRecentServeCacheTtlMs ?? 0,
    warn: (message) => warnings.push(message),
    now: () => nowValue,
  });

  return {
    get liveLimit() {
      return liveLimit;
    },
    get liveKinds() {
      return liveKinds;
    },
    get transcriptRequest() {
      return transcriptRequest;
    },
    get transcriptCallCount() {
      return transcriptCallCount;
    },
    setNow: (value: number) => {
      nowValue = value;
    },
    repoWatchCalls,
    service,
    warnings,
  };
}

describe("BrokerRepoTailService", () => {
  test("parses bounded positive integer query parameters", () => {
    expect(parseTailLimit(new URL("http://test/tail"))).toBe(500);
    expect(parseTailLimit(new URL("http://test/tail?limit=-1"))).toBe(500);
    expect(parseTailLimit(new URL("http://test/tail?limit=2000"))).toBe(2_000);
    expect(parseTailLimit(new URL("http://test/tail?limit=20000"))).toBe(10_000);
    expect(parsePositiveIntParam(new URL("http://test/repo?maxRoots=300"), "maxRoots", 128)).toBe(128);
    expect(parsePositiveIntParam(new URL("http://test/repo?maxRoots=0"), "maxRoots", 128)).toBeUndefined();
  });

  test("reads repo watch snapshots from URL options and includes tail hints", async () => {
    const harness = createHarness({ now: 10_000 });

    await harness.service.readRepoWatchSnapshotForUrl(new URL(
      "http://test/v1/repo-watch/snapshot?includeTail=1&includeDiff=true&includeLastCommit=1&native=false&maxRoots=12&maxWorktrees=3&maxFilesPerWorktree=55&scanBudgetMs=222",
    ));

    expect(harness.repoWatchCalls).toEqual([
      expect.objectContaining({
        force: false,
        includeDiff: true,
        includeLastCommit: true,
        useNativeRepoService: false,
        maxRoots: 12,
        maxWorktrees: 3,
        maxFilesPerWorktree: 55,
        scanBudgetMs: 222,
        cacheTtlMs: 60_000,
        hints: expect.arrayContaining<RepoWatchPathHint>([
          expect.objectContaining({ path: "/repo/from-broker", source: "agent" }),
          expect.objectContaining({ path: "/repo/from-tail", source: "tail-process" }),
        ]),
      }),
    ]);
  });

  test("deduplicates warm requests and reports warm failures", async () => {
    const harness = createHarness({
      repoWatchReject: new Error("boom"),
    });

    const first = harness.service.warmRepoWatchSnapshot("test");
    const second = harness.service.warmRepoWatchSnapshot("test");
    expect(first).toBe(second);
    await first;

    expect(harness.repoWatchCalls).toHaveLength(1);
    expect(harness.repoWatchCalls[0]).toEqual(expect.objectContaining({
      force: true,
      includeDiff: true,
      includeLastCommit: true,
    }));
    expect(harness.warnings).toEqual([
      "[openscout-runtime] repo-watch test warm failed: boom",
    ]);
  });

  test("progressive reads pin their scan without triggering a second stale warm", async () => {
    const harness = createHarness({ now: 100_000 });
    await harness.service.readRepoWatchSnapshotForUrl(new URL(
      "http://test/v1/repo-watch/snapshot?progressive=1&scanId=pass-1&maxRoots=128",
    ));
    expect(harness.repoWatchCalls).toHaveLength(1);
    expect(harness.repoWatchCalls[0]).toMatchObject({ progressive: true, scanId: "pass-1", maxRoots: 128 });
  });

  test("schedules stale repo-watch rehydrate in the background", async () => {
    const harness = createHarness({
      repoSnapshots: [
        repoSnapshot({ generatedAt: 1_000 }),
        repoSnapshot({ generatedAt: 100_000 }),
      ],
      now: 100_000,
    });

    await harness.service.readRepoWatchSnapshotForUrl(new URL("http://test/v1/repo-watch/snapshot?includeDiff=1"));
    await Promise.resolve();

    expect(harness.repoWatchCalls).toHaveLength(2);
    expect(harness.repoWatchCalls[0]).toEqual(expect.objectContaining({
      force: false,
      includeDiff: true,
      cacheTtlMs: 60_000,
    }));
    expect(harness.repoWatchCalls[1]).toEqual(expect.objectContaining({
      force: true,
      includeDiff: true,
      includeLastCommit: false,
    }));
  });

  test("merges recent live and transcript tail events by id and timestamp", async () => {
    const harness = createHarness({
      liveEvents: [
        tailEvent({ id: "b", ts: 20, summary: "live b" }),
        tailEvent({ id: "same", ts: 30, summary: "live wins" }),
      ],
      transcriptEvents: [
        tailEvent({ id: "a", ts: 10, summary: "transcript a" }),
        tailEvent({ id: "same", ts: 25, summary: "transcript replaced" }),
      ],
      now: 42_000,
    });

    const payload = await harness.service.readTailRecentPayload(
      new URL("http://test/v1/tail/recent?limit=2&transcripts=1"),
    );

    expect(harness.liveLimit).toBe(2);
    expect(harness.transcriptRequest).toEqual({
      limit: 800,
      perTranscriptLineLimit: 50,
    });
    expect(payload).toEqual({
      generatedAt: 42_000,
      limit: 2,
      cursor: "same",
      events: [
        expect.objectContaining({ id: "b", summary: "live b" }),
        expect.objectContaining({ id: "same", summary: "live wins" }),
      ],
    });
  });

  test("keeps one copy of a line the live buffer and the replay number differently", async () => {
    const harness = createHarness({
      liveEvents: [
        tailEvent({ id: "s:1227", ts: 30, summary: "Write door.tsx" }),
      ],
      transcriptEvents: [
        tailEvent({ id: "s:77", ts: 30, summary: "Write door.tsx" }),
        tailEvent({ id: "s:30", ts: 20, summary: "[attachment]" }),
        tailEvent({ id: "s:31", ts: 20, summary: "[attachment]" }),
      ],
    });

    const payload = await harness.service.readTailRecentPayload(
      new URL("http://test/v1/tail/recent?limit=10&transcripts=1"),
    );

    expect(payload.events.map((event) => event.id)).toEqual(["s:30", "s:31", "s:1227"]);
  });

  test("filters assistant replies before the final limit despite newer technical events", async () => {
    const technicalEvents = Array.from({ length: 12_000 }, (_, index) => tailEvent({
      id: `tool-${index}`,
      ts: index + 2,
      kind: "tool",
      summary: `technical event ${index}`,
    }));
    const harness = createHarness({
      liveEvents: [
        tailEvent({
          id: "reply-that-must-survive",
          ts: 1,
          kind: "assistant",
          summary: "The requested work is ready.",
        }),
        ...technicalEvents,
      ],
      now: 42_000,
    });

    const payload = await harness.service.readTailRecentPayload(
      new URL("http://test/v1/tail/recent?limit=1&mode=assistant-replies"),
    );

    expect(harness.liveLimit).toBe(1);
    expect(harness.liveKinds).toEqual(["assistant"]);
    expect(payload.events).toEqual([
      expect.objectContaining({
        id: "reply-that-must-survive",
        summary: "The requested work is ready.",
      }),
    ]);
  });

  test("bounds transcript replay and returned events to the requested activity window", async () => {
    const harness = createHarness({
      liveEvents: [
        tailEvent({ id: "live-old", ts: 600_000 }),
        tailEvent({ id: "live-new", ts: 950_000 }),
      ],
      transcriptEvents: [
        tailEvent({ id: "transcript-old", ts: 650_000 }),
        tailEvent({ id: "transcript-new", ts: 900_000 }),
      ],
      now: 1_000_000,
    });

    const payload = await harness.service.readTailRecentPayload(
      new URL("http://test/v1/tail/recent?limit=20&transcripts=1&windowMs=300000"),
    );

    expect(harness.transcriptRequest).toEqual({
      limit: 800,
      perTranscriptLineLimit: 50,
      since: 700_000,
    });
    expect(payload.events.map((event) => event.id)).toEqual([
      "transcript-new",
      "live-new",
    ]);
  });

  test("assistant reply mode keeps only the latest reply per source and session", async () => {
    const harness = createHarness({
      liveEvents: [
        tailEvent({ id: "codex-old", ts: 10, summary: "old Codex reply" }),
        tailEvent({ id: "codex-new", ts: 20, summary: "new Codex reply" }),
        tailEvent({
          id: "claude-new",
          ts: 30,
          source: "claude",
          summary: "new Claude reply",
        }),
      ],
      now: 42_000,
    });

    const payload = await harness.service.readTailRecentPayload(
      new URL("http://test/v1/tail/recent?limit=10&mode=assistant-replies"),
    );

    expect(payload.events.map((event) => event.id)).toEqual(["codex-new", "claude-new"]);
  });

  test("keeps Cursor process samples out of the presented tail only", async () => {
    const harness = createHarness({
      liveEvents: [
        tailEvent({
          id: "cursor-sample",
          ts: 10,
          source: "cursor",
          kind: "system",
          summary: "process sample · openscout, vox",
          raw: { rows: [{ processName: "Cursor Helper openscout" }] },
        }),
        tailEvent({
          id: "cursor-activity",
          ts: 20,
          source: "cursor",
          kind: "system",
          summary: "agent process exited",
        }),
      ],
      now: 42_000,
    });

    const payload = await harness.service.readTailRecentPayload(
      new URL("http://test/v1/tail/recent?limit=50"),
    );

    expect(payload.events.map((event) => event.id)).toEqual(["cursor-activity"]);
  });
});

describe("task-scoped tail history", () => {
  test("a published edit invalidates only its session snapshot inside the serve TTL", async () => {
    const sessionEvents: TailEvent[] = [];
    const { service } = createHarness({ sessionEvents, tailRecentServeCacheTtlMs: 5000 });
    const read = () => service.readTailRecentPayloadWithTiming(new URL("http://test/v1/tail/recent?sessionId=live"));
    try {
      expect((await read()).payload.events).toEqual([]);
      ingestLiveTailEvent(tailEvent({ id: "other", ts: 1, sessionId: "sibling" }));
      expect((await read()).timings.some(t => t.name === "tail-serve-cache")).toBe(true);
      const edit = tailEvent({ id: "new", ts: 2, sessionId: "live", kind: "tool-result" });
      sessionEvents.push(edit);
      ingestLiveTailEvent(edit);
      expect((await read()).payload.events).toEqual([edit]);
    } finally {
      tail.resetTailEventBuffers();
    }
  });

  test("a quiet task is not evicted by a busier sibling or the fleet cache", async () => {
    const quiet = tailEvent({ id: "quiet", ts: 1, sessionId: "quiet-session" });
    const busy = tailEvent({ id: "busy", ts: 999, sessionId: "busy-session" });
    const { service } = createHarness({ liveEvents: [busy], transcriptEvents: [busy], sessionEvents: [quiet, busy], tailRecentServeCacheTtlMs: 5_000 });
    const read = (query: string) => service.readTailRecentPayloadWithTiming(new URL(`http://test/v1/tail/recent?limit=1&transcripts=true${query}`));
    expect((await read("")).payload.events).toEqual([busy]);
    expect((await read("&sessionId=quiet-session")).payload.events).toEqual([quiet]);
    expect((await read("&sessionId=busy-session")).payload.events).toEqual([busy]);
    expect((await read("&sessionId=missing-session")).payload.events).toEqual([]);
  });
});

describe("BrokerRepoTailService tail/recent serve-cache", () => {
  const replayUrl = new URL("http://test/v1/tail/recent?limit=500&transcripts=true");

  test("with TTL=0 every call re-reads transcripts", async () => {
    const harness = createHarness({
      transcriptEvents: [tailEvent({ id: "t1", ts: 1 })],
    });

    await harness.service.readTailRecentPayloadWithTiming(replayUrl);
    await harness.service.readTailRecentPayloadWithTiming(replayUrl);

    expect(harness.transcriptCallCount).toBe(2);
  });

  test("with TTL>0 a second call within the window serves the cached payload", async () => {
    const harness = createHarness({
      tailRecentServeCacheTtlMs: 5_000,
      transcriptEvents: [tailEvent({ id: "t1", ts: 1 })],
    });

    const first = await harness.service.readTailRecentPayloadWithTiming(replayUrl);
    const second = await harness.service.readTailRecentPayloadWithTiming(replayUrl);

    expect(harness.transcriptCallCount).toBe(1);
    expect(second.payload.events).toEqual(first.payload.events);
    expect(second.payload.events).not.toBe(first.payload.events);
    expect(second.timings.find((metric) => metric.name === "tail-serve-cache")).toBeDefined();
  });

  test("after the TTL expires the next call recomputes", async () => {
    const harness = createHarness({
      tailRecentServeCacheTtlMs: 5_000,
      transcriptEvents: [tailEvent({ id: "t1", ts: 1 })],
    });

    await harness.service.readTailRecentPayloadWithTiming(replayUrl);
    harness.setNow(106_000);
    await harness.service.readTailRecentPayloadWithTiming(replayUrl);

    expect(harness.transcriptCallCount).toBe(2);
  });

  test("concurrent in-flight requests share one underlying call", async () => {
    const gate = Promise.withResolvers<void>();
    const harness = createHarness({
      tailRecentServeCacheTtlMs: 5_000,
      transcriptEvents: [tailEvent({ id: "t1", ts: 1 })],
      transcriptGate: gate.promise,
    });

    const first = harness.service.readTailRecentPayloadWithTiming(replayUrl);
    const second = harness.service.readTailRecentPayloadWithTiming(replayUrl);
    expect(harness.transcriptCallCount).toBe(0);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);

    expect(harness.transcriptCallCount).toBe(1);
    expect(b.payload.events).toEqual(a.payload.events);
  });

  test("keeps different replay windows in separate cache entries", async () => {
    const harness = createHarness({
      tailRecentServeCacheTtlMs: 5_000,
      transcriptEvents: [tailEvent({ id: "t1", ts: 99_000 })],
    });

    await harness.service.readTailRecentPayloadWithTiming(new URL(`${replayUrl}&windowMs=300000`));
    await harness.service.readTailRecentPayloadWithTiming(new URL(`${replayUrl}&windowMs=1800000`));

    expect(harness.transcriptCallCount).toBe(2);
  });
});

test("HTTP tail filters share tRPC matching semantics and separate cached results", async () => {
  const liveEvents = [tailEvent({ id: "one", ts: 1, source: "codex", project: "PROJECT", cwd: "/repo", summary: "Hello World" }),
    tailEvent({ id: "two", ts: 2, source: "claude", kind: "tool", summary: "Different" })];
  const h = createHarness({ liveEvents, tailRecentServeCacheTtlMs: 10_000 });
  const first = await h.service.readTailRecentPayload(new URL("http://test/v1/tail/recent?sources=CODEX&kinds=assistant&project=project&cwd=REPO&query=hello"));
  expect(first.events.map(e => e.id)).toEqual(["one"]);
  const second = await h.service.readTailRecentPayload(new URL("http://test/v1/tail/recent?sources=claude&kinds=tool"));
  expect(second.events.map(e => e.id)).toEqual(["two"]);
});

test("HTTP named-session tail also applies the remaining filters", async () => {
  const h = createHarness({ sessionEvents: [tailEvent({ id: "one", ts: 1 }), tailEvent({ id: "two", ts: 2, source: "claude" })] });
  const payload = await h.service.readTailRecentPayload(new URL("http://test/v1/tail/recent?sessionId=session-1&sources=claude"));
  expect(payload.events.map(e => e.id)).toEqual(["two"]);
});

test("reply readers join one cold seed and project the same sessions as the widest history read", async () => {
  const transcriptGate = Promise.withResolvers<void>();
  const h = createHarness({
    transcriptEvents: [
      tailEvent({ id: "quiet", ts: 1, sessionId: "quiet", summary: "full ".repeat(200) }),
      tailEvent({ id: "old", ts: 2 }),
      tailEvent({ id: "internal", ts: 5, raw: { payload: { role: "developer" } } }),
    ],
    liveEvents: [tailEvent({ id: "live", ts: 3 }), tailEvent({ id: "hint", ts: 4, summary: "[assistant]" })],
    transcriptGate: transcriptGate.promise,
  });
  const view = h.service.replies;
  expect((await view.read(200, false)).state).toBe("unavailable");
  const release = view.acquire();
  try {
    const first = view.read(200, true);
    const second = view.read(60, true);
    expect((await view.read(200, false)).state).toBe("refreshing");
    transcriptGate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.events).toEqual(b.events);
    expect(a.events.map(event => event.id)).toEqual(["quiet", "live"]);
    expect(a.events[0]!.summary).toHaveLength(1_000);
    expect(h.transcriptCallCount).toBe(1);
    expect(h.transcriptRequest).toMatchObject({ skipActiveGrace: true, kinds: ["assistant"], perTranscriptLineLimit: 200 });
    const previous = await h.service.readTailRecentPayload(new URL("http://test/v1/tail/recent?mode=assistant-replies&limit=200&transcripts=1"));
    expect(a.events.map(event => event.id)).toEqual(previous.events.map(event => event.id));
  } finally {
    release();
    transcriptGate.resolve();
  }
});

test("cold session readers join discovery before publishing a ready window", async () => {
  tail.resetDiscovery();
  const gate = Promise.withResolvers<void>();
  let scans = 0;
  const scan = tail.runDiscovery([{
    name: "fixture",
    discoverProcesses: () => [],
    async discoverTranscripts() { scans++; await gate.promise; return []; },
    parseLine: () => null,
  }]);
  const h = createHarness({
    getDiscovery: getTailDiscovery,
    transcriptEvents: [tailEvent({ id: "quiet", ts: Date.now() })],
  });
  const release = h.service.sessions.acquire();
  try {
    const backfill = h.service.sessions.read(200, true);
    const other = h.service.sessions.read(200, true);
    // The ordinary display path can return immediately during the same scan.
    expect((await getTailDiscovery(false)).readStatus?.initialized).toBe(false);
    expect((await h.service.sessions.read(200, false)).state).toBe("refreshing");
    expect(h.transcriptCallCount).toBe(0);
    gate.resolve();
    for (const page of await Promise.all([backfill, other])) {
      expect(page.state).toBe("ready");
      expect(page.events.map(e => e.id)).toEqual(["quiet"]);
    }
    expect(h.transcriptCallCount).toBe(1);
    expect(h.transcriptRequest?.skipActiveGrace).toBe(true);
    expect(scans).toBe(1);
  } finally {
    release();
    gate.resolve();
    await scan;
    tail.resetDiscovery();
  }
});

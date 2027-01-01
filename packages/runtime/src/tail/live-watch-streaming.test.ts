import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { appendFileSync, closeSync, openSync, writeSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { acpStreamEventToTailEvent } from "../acp-agent-invocation.js";
import { HarnessTopologyObserver } from "../harness-topology/service.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { ClaudeSource } from "./claude-source.js";
import { CodexSource } from "./codex-source.js";
import {
  __testing,
  ingestLiveTailEvent,
  nudgeTailWatcher,
  tailMemoryStats,
  tailEventMatchesSessionRef,
} from "./service.js";
import { serveTailSseStream } from "./sse-stream.js";
import { TranscriptWatches } from "./transcript-files.js";
import type { TailEvent } from "./types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function installCodexLog(cwd: string, i: number, deferred?: () => void) {
  const transcriptPath = join(cwd, i + ".jsonl");
  if (!deferred) writeFileSync(transcriptPath, "");
  const session = { source: "codex", cwd, pid: 100 + i, harness: "unattributed" } as const;
  const key = await __testing.installWatcher({
    source: deferred ? { ...CodexSource, readStoreState() { deferred(); return undefined; } } : CodexSource,
    process: { ...session, ppid: 1, command: "codex", etime: "00:04", parentChain: [] },
    transcript: { ...session, sessionId: "log-" + i, transcriptPath, mtimeMs: Date.now(), size: 0, project: "test", parentPid: 1 },
    attachFsWatch: true,
  });
  return { key, transcriptPath };
}

afterEach(() => {
  __testing.clearWatchers();
  __testing.resetTailEventBuffers();
  __testing.resetQuietTailCoalescer();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("live watch streaming in runtime", () => {
  test("fs.watch pumps newly appended transcript lines promptly and cleans up handles", async () => {
    const dir = makeTempDir("scout-tail-fswatch-");
    const transcriptPath = join(dir, "session-fs-1.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: "initial" } })}\n`,
    );

    const received: TailEvent[] = [];
    const unsubscribe = __testing.addPublicSubscriberWithoutLoop((event) => {
      received.push(event);
    });

    try {
      await __testing.installWatcher({
        source: ClaudeSource,
        process: {
          pid: 12345,
          ppid: 1,
          command: "claude",
          etime: "00:10",
          cwd: dir,
          harness: "unattributed",
          parentChain: [],
          source: "claude",
        },
        transcript: {
          source: "claude",
          sessionId: "session-fs-1",
          transcriptPath,
          mtimeMs: Date.now(),
          size: 0,
          project: "test-proj",
          cwd: dir,
          harness: "unattributed",
          pid: 12345,
          parentPid: 1,
        },
        attachFsWatch: true,
      });

      expect(__testing.fsWatcherCount()).toBe(1);
      // Let macOS kqueue/FSEvents finish arming the newly attached watcher before appending.
      await Bun.sleep(50);

      appendFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "live fs event!" }] } })}\n`,
      );

      const deadline = Date.now() + 5_000;
      while (received.length === 0 && Date.now() < deadline) {
        await Bun.sleep(25);
      }

      expect(received.length).toBeGreaterThanOrEqual(1);
      expect(received.some((event) => event.summary.includes("live fs event!"))).toBe(true);
    } finally {
      unsubscribe();
      __testing.clearWatchers();
    }

    expect(__testing.fsWatcherCount()).toBe(0);
  });

  test("notifications during a slow transcript read trigger one follow-up", async () => {
    const cwd = makeTempDir("scout-tail-overlap-");
    const transcriptPath = join(cwd, "writer.db");
    writeFileSync(transcriptPath, "");
    const session = { source: "codex", cwd, pid: 123, harness: "unattributed" } as const;
    let size = 1, reads = 0;
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const key = await __testing.installWatcher({
      source: {
        ...CodexSource,
        parseFile: () => [],
        async readStoreState() {
          const snapshot = { size, mtimeMs: size };
          if (++reads === 2) {
            captured.resolve();
            await release.promise;
          }
          return snapshot;
        },
      },
      process: { ...session, ppid: 1, command: "codex", etime: "00:04", parentChain: [] },
      transcript: { ...session, sessionId: "slow", transcriptPath, mtimeMs: 1, size, project: "test", parentPid: 1 },
    });
    const first = __testing.pumpWatcher(key);
    await captured.promise;
    size = 2;
    for (let i = 0; i < 10; i++) nudgeTailWatcher(transcriptPath);
    release.resolve();
    await first;
    // Drain the queued work without advancing the periodic repair clock.
    await Bun.sleep(0);
    expect(__testing.watcherOffset(key)).toBe(2);
    expect(reads).toBe(3); // seed, original read, one follow-up
  });

  test("shared watches route equal names only within their directory and release unused handles", async () => {
    const makeLogs = () => {
      const dir = makeTempDir("scout-watch-scope-");
      // Create the files only after registration. Otherwise delayed creation
      // events from setup can look like changes to an untouched sibling.
      return ["first.jsonl", "second.jsonl"].map(name => ({
        source: { name: "claude" }, transcriptPath: join(dir, name),
      }));
    };
    const a = makeLogs();
    const b = makeLogs();
    const changed = new Set<string>();
    const pool = new TranscriptWatches(2, row => changed.add(row.transcriptPath));
    try {
      pool.reconcile([a[0]!, b[0]!, a[1]!, b[1]!]);
      // A newly discovered sibling joins the same handle even at capacity.
      pool.remove(b[1]!);
      pool.add(b[1]!);
      expect(pool.size).toBe(2);
      await Bun.sleep(100);
      appendFileSync(a[0]!.transcriptPath, "a");
      appendFileSync(b[1]!.transcriptPath, "b");
      const deadline = Date.now() + 3_000;
      while (changed.size < 2 && Date.now() < deadline) await Bun.sleep(25);
      expect([...changed].sort()).toEqual([a[0]!.transcriptPath, b[1]!.transcriptPath].sort());
      pool.reconcile([a[0]!]);
      expect(pool.size).toBe(1);
    } finally {
      pool.reconcile([]);
    }
    expect(pool.size).toBe(0);
  });

  test("one busy transcript directory delivers every named change beyond the handle budget", async () => {
    const cwd = makeTempDir("scout-transcript-directory-");
    const logs = [];
    const received: TailEvent[] = [];
    const stop = __testing.addPublicSubscriberWithoutLoop(event => received.push(event));
    try {
      // Defer the first file's creation. A setup write can be delivered late
      // by the OS. Count even attempted reads of this registered path.
      let quietReads = 0;
      for (let i = 0; i < 96; i++) {
        const log = await installCodexLog(cwd, i, i === 0 ? () => quietReads++ : undefined);
        __testing.setWatcherCadence(log.key, { lastObservedChangeAt: 0 });
        logs.push(log);
      }
      __testing.reconcileFsWatchers();
      // No periodic pump or open-writer observer can help this test.
      expect(tailMemoryStats().openLogWatchers).toBe(0);
      // Arm the directory watch and observe a first write before the burst.
      await Bun.sleep(100);
      const sentinel = logs[1]!;
      appendFileSync(sentinel.transcriptPath, "\n");
      const armed = Date.now() + 3_000;
      while (!__testing.watcherOffset(sentinel.key) && Date.now() < armed) await Bun.sleep(25);
      expect(__testing.watcherOffset(sentinel.key)).toBe(1);
      expect(quietReads).toBe(1); // initial seed only
      const line = (i: number) => JSON.stringify({
        type: "response_item", timestamp: new Date().toISOString(),
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "burst-" + i }] },
      }) + "\n";
      writeFileSync(join(cwd, "unrelated.jsonl"), line(0));
      for (let i = 1; i < logs.length; i++) appendFileSync(logs[i]!.transcriptPath, line(i));
      const until = Date.now() + 3_000;
      while (received.length < logs.length - 1 && Date.now() < until) await Bun.sleep(25);
      expect(received.map(e => e.sessionId).sort()).toEqual(logs.slice(1).map((_, i) => "log-" + (i + 1)).sort());
      expect(quietReads).toBe(1);
      expect(__testing.fsWatcherCount()).toBe(1);
      // Prove the quiet row was subscribed and the counter really sees it.
      writeFileSync(logs[0]!.transcriptPath, line(0));
      const created = Date.now() + 3_000;
      while (received.length < logs.length && Date.now() < created) await Bun.sleep(25);
      expect(received.at(-1)?.sessionId).toBe("log-0");
      expect(quietReads).toBeGreaterThan(1);
    } finally {
      stop();
      __testing.reconcileFsWatchers();
    }
    expect(__testing.fsWatcherCount()).toBe(0);
  });

  test("open-log observers stay bounded and only run with a viewer and recent activity", async () => {
    const cwd = makeTempDir("scout-open-demand-");
    const keys = [];
    const stopInternal = __testing.addInternalSubscriberWithoutLoop(() => {});
    let stopPublic: (() => void) | undefined;
    try {
      for (let i = 0; i < 6; i++) keys.push((await installCodexLog(cwd, i)).key);
      __testing.reconcileFsWatchers();
      expect(tailMemoryStats().openLogWatchers).toBe(0);
      stopPublic = __testing.addPublicSubscriberWithoutLoop(() => {});
      __testing.reconcileFsWatchers();
      expect(tailMemoryStats().openLogWatchers).toBe(process.platform === "darwin" ? 4 : 0);
      for (const key of keys.slice(1)) __testing.setWatcherCadence(key, { lastObservedChangeAt: 0 });
      __testing.reconcileFsWatchers();
      expect(tailMemoryStats().openLogWatchers).toBe(process.platform === "darwin" ? 1 : 0);
      stopPublic();
      __testing.reconcileFsWatchers();
      expect(tailMemoryStats().openLogWatchers).toBe(0);
    } finally {
      stopPublic?.();
      stopInternal();
    }
  });

  test("a Codex edit arrives before the writer closes its transcript, without a poll tick", async () => {
    const cwd = makeTempDir("scout-open-log-");
    const transcriptPath = join(cwd, "codex.jsonl");
    const fd = openSync(transcriptPath, "a");
    const received: TailEvent[] = [];
    let onEdit: ((event: TailEvent) => void) | undefined;
    const unsubscribe = __testing.addPublicSubscriberWithoutLoop(event => {
      received.push(event);
      onEdit?.(event);
    });
    try {
      const session = { source: "codex", cwd, pid: 123, harness: "unattributed" } as const;
      await __testing.installWatcher({
        source: CodexSource,
        process: { ...session, ppid: 1, command: "codex", etime: "00:04", parentChain: [] },
        transcript: { ...session, sessionId: "live-edit", transcriptPath, mtimeMs: Date.now(), size: 0, project: "test", parentPid: 1 },
      });
      __testing.reconcileFsWatchers();
      const write = (id: string) => writeSync(fd, JSON.stringify({
        timestamp: new Date().toISOString(), type: "event_msg",
        payload: { type: "item_completed", item: { id, type: "FileChange", status: "completed", changes: [{ path: id }] } },
      }) + "\n");
      for (const id of ["first.ts", "second.ts"]) {
        await new Promise<void>(resolve => {
          onEdit = event => { if (event.summary.includes(id)) resolve(); };
          write(id);
        });
        expect(received.filter(e => e.summary.includes(id))).toHaveLength(1);
      }
    } finally {
      unsubscribe();
      __testing.reconcileFsWatchers();
      closeSync(fd);
    }
    expect(__testing.fsWatcherCount()).toBe(0);
  });

  test("ingestLiveTailEvent publishes immediately and acpStreamEventToTailEvent translates lifecycle events", () => {
    const received: TailEvent[] = [];
    const unsubscribe = __testing.addPublicSubscriberWithoutLoop((event) => {
      received.push(event);
    });

    try {
      const toolEvent = acpStreamEventToTailEvent({
        source: "antigravity",
        sessionId: "ag-session-42",
        cwd: "/tmp/demo-repo",
        seq: 1,
        ts: 1_700_000_000_000,
        event: {
          event: "block:start",
          sessionId: "internal-1",
          turnId: "turn-1",
          block: {
            id: "blk-1",
            turnId: "turn-1",
            status: "started",
            index: 0,
            type: "action",
            action: {
              kind: "command",
              command: "bun test",
              status: "running",
              output: "",
            },
          },
        },
      });
      expect(toolEvent).not.toBeNull();
      expect(toolEvent?.kind).toBe("tool");
      expect(toolEvent?.summary).toBe("Shell · bun test");

      const deltaIgnored = acpStreamEventToTailEvent({
        source: "antigravity",
        sessionId: "ag-session-42",
        cwd: "/tmp/demo-repo",
        seq: 2,
        event: {
          event: "block:delta",
          sessionId: "internal-1",
          turnId: "turn-1",
          blockId: "blk-2",
          text: "token",
        },
      });
      expect(deltaIgnored).toBeNull();

      ingestLiveTailEvent(toolEvent!);
      expect(received).toHaveLength(1);
      expect(received[0]?.id).toBe("acp-live:antigravity:ag-session-42:1");
      expect(received[0]?.project).toBe("demo-repo");
    } finally {
      unsubscribe();
    }
  });

  test("tailEventMatchesSessionRef normalizes route prefixes and serveTailSseStream filters by sessionId", async () => {
    expect(tailEventMatchesSessionRef("abc-123", "session:claude:abc-123")).toBe(true);
    expect(tailEventMatchesSessionRef("abc-123", "abc-123.jsonl")).toBe(true);
    expect(tailEventMatchesSessionRef("abc-123", "other-999")).toBe(false);

    const req = new EventEmitter() as unknown as RuntimeHttpRequestLike;
    (req as { headers: Record<string, string> }).headers = {};

    const chunks: string[] = [];
    const resEmitter = new EventEmitter();
    const res = Object.assign(resEmitter, {
      destroyed: false,
      writableEnded: false,
      writeHead: () => res,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
      end: () => {
        res.writableEnded = true;
      },
    }) as unknown as RuntimeHttpResponseLike;

    serveTailSseStream({
      request: req,
      response: res,
      url: new URL("http://127.0.0.1:43110/v1/tail/stream?sessionId=session:claude:target-sess&kinds=tool"),
    });

    ingestLiveTailEvent({
      id: "ev-wrong-sess",
      ts: Date.now(),
      source: "claude",
      sessionId: "other-sess",
      pid: 1,
      parentPid: null,
      project: "p",
      cwd: "/tmp/p",
      harness: "scout-managed",
      kind: "tool",
      summary: "ignored other session",
    });
    ingestLiveTailEvent({
      id: "ev-wrong-kind",
      ts: Date.now(),
      source: "claude",
      sessionId: "target-sess",
      pid: 1,
      parentPid: null,
      project: "p",
      cwd: "/tmp/p",
      harness: "scout-managed",
      kind: "system",
      summary: "ignored system kind",
    });
    ingestLiveTailEvent({
      id: "ev-match",
      ts: Date.now(),
      source: "claude",
      sessionId: "target-sess",
      pid: 1,
      parentPid: null,
      project: "p",
      cwd: "/tmp/p",
      harness: "scout-managed",
      kind: "tool",
      summary: "matched tool call",
    });

    await Bun.sleep(40);
    (req as unknown as EventEmitter).emit("close");
    await Bun.sleep(20);

    const streamText = chunks.join("");
    expect(streamText).toContain("event: ready");
    expect(streamText).toContain("id: ev-match");
    expect(streamText).toContain("matched tool call");
    expect(streamText).not.toContain("ev-wrong-sess");
    expect(streamText).not.toContain("ev-wrong-kind");
    expect(nudgeTailWatcher("nonexistent-session")).toBe(false);
  });

  test("HarnessTopologyObserver triggers promptly via fs.watch when team files change", async () => {
    const homeDir = makeTempDir("scout-topo-fswatch-");
    const teamDir = join(homeDir, ".claude", "teams", "alpha");
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(
      join(teamDir, "config.json"),
      JSON.stringify({
        name: "alpha",
        description: "Initial team",
        members: [{ name: "lead", agentId: "lead@alpha", agentType: "team-lead" }],
      }),
    );

    const observer = new HarnessTopologyObserver({
      homeDir,
      sources: ["claude"],
      pollIntervalMs: 60_000,
    });

    const events: Array<{ kind: string; agents: number }> = [];
    const unsubscribe = observer.subscribe((event) => {
      events.push({
        kind: event.kind,
        agents: event.observation?.summary.agents ?? 0,
      });
    });

    try {
      const initialDeadline = Date.now() + 2_000;
      while (events.length < 1 && Date.now() < initialDeadline) {
        await Bun.sleep(25);
      }
      expect(events.length).toBeGreaterThanOrEqual(1);

      writeFileSync(
        join(teamDir, "config.json"),
        JSON.stringify({
          name: "alpha",
          description: "Updated team",
          members: [
            { name: "lead", agentId: "lead@alpha", agentType: "team-lead" },
            { name: "worker-1", agentId: "worker-1@alpha", agentType: "general-purpose" },
          ],
        }),
      );

      const updateDeadline = Date.now() + 3_000;
      while (!events.some((event) => event.agents >= 2) && Date.now() < updateDeadline) {
        await Bun.sleep(40);
      }

      expect(events.some((event) => event.agents >= 2)).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});

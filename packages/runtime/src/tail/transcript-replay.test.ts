import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ClaudeSource } from "./claude-source.js";
import { CodexSource } from "./codex-source.js";
import { PiSource } from "./pi-source.js";
import { withSessionModels } from "./session-model.js";
import { visitAppendedLines, visitHeadLines, walkRecentFiles, type FollowPoint } from "./transcript-files.js";
import { replayTranscript, type KeptReplay, type TranscriptReplayRequest } from "./transcript-replay.js";
import type { TailEventKind, TranscriptSource } from "./types.js";

// As the service registers them.
const claude = withSessionModels(ClaudeSource);
const codex = withSessionModels(CodexSource);
const pi = withSessionModels(PiSource);

let root = "";
let path = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openscout-transcript-replay-"));
  path = join(root, "session.jsonl");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const at = (index: number) => new Date(Date.UTC(2026, 10, 1) + index * 1_000).toISOString();
const jsonl = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

function claudeRecord(index: number, options: { timed?: boolean; text?: string; model?: string } = {}): unknown {
  const timestamp = options.timed === false ? {} : { timestamp: at(index) };
  const text = options.text ?? `line ${index} ${"é".repeat(index % 40)}`;
  if (index % 3 === 0) return { type: "user", sessionId: "s", ...timestamp, message: { role: "user", content: text } };
  const content = index % 3 === 1
    ? [{ type: "tool_use", id: `t${index}`, name: "Bash", input: { command: text } }]
    : [{ type: "text", text }];
  return {
    type: "assistant", sessionId: "s", ...timestamp,
    message: { id: `m${index}`, role: "assistant", model: options.model ?? "claude-opus-5-5", content },
  };
}

function codexRecord(index: number): unknown {
  const item = (payload: Record<string, unknown>) => ({ timestamp: at(index), type: "response_item", payload });
  if (index % 4 === 0) return item({ type: "function_call", name: "exec_command", call_id: `c${index}`, arguments: JSON.stringify({ cmd: `ls ${index}` }) });
  // The result comes three lines after its call, so windows often split them.
  if (index % 4 === 3) return item({ type: "function_call_output", call_id: `c${index - 3}`, output: `out ${index}` });
  return item({ type: "message", role: index % 4 === 1 ? "user" : "assistant", content: [{ type: "text", text: `message ${index}` }] });
}

function piRecord(index: number): unknown {
  const id = index % 2 === 0 ? { id: `p${index}` } : {};
  return { type: "message", ...id, timestamp: at(index), message: { role: index % 2 ? "user" : "assistant", model: "glm-5", content: [{ type: "text", text: `pi ${index}` }] } };
}

type RequestOptions = {
  subagent?: boolean; cwd?: string; lineLimit?: number; readBytes?: number; kinds?: TailEventKind[]; kindQuota?: number;
};

function request(source: TranscriptSource, options: RequestOptions = {}): TranscriptReplayRequest {
  const stats = statSync(path);
  const readBytes = options.readBytes ?? 8 * 1024 * 1024;
  return {
    source,
    transcriptPath: path,
    context: {
      process: {
        pid: 1, ppid: 0, command: source.name, etime: "0:01", cwd: "/example/project", harness: "unattributed", parentChain: [], source: source.name,
      },
      transcript: {
        source: source.name, transcriptPath: path, sessionId: "s", subagentId: options.subagent ? "child" : null,
        cwd: options.cwd ?? "/example/project", project: "project", harness: "unattributed", mtimeMs: stats.mtimeMs, size: stats.size,
      },
      lineOffset: 0,
    },
    lineLimit: options.lineLimit ?? 2_000,
    initialReadBytes: options.kinds ? Math.min(readBytes, 2_048) : readBytes,
    maxReadBytes: readBytes,
    kinds: options.kinds ? new Set(options.kinds) : null,
    kindQuota: options.kindQuota,
    compact: (event) => event,
  };
}

/** What `run` returned, and the bytes it read from any file. */
async function counted<T>(run: () => Promise<T>): Promise<{ result: T; bytes: number }> {
  const probe = await open(path, "r");
  const reads = spyOn(Object.getPrototypeOf(probe) as typeof probe, "read");
  await probe.close();
  try {
    const result = await run();
    let bytes = 0;
    for (const read of reads.mock.results) bytes += (await read.value as { bytesRead: number }).bytesRead;
    return { result, bytes };
  } finally {
    reads.mockRestore();
  }
}

/** Replay from `kept`, and hold it to what a whole read of the same file returns. */
async function continued(source: TranscriptSource, kept: KeptReplay | null, options: RequestOptions = {}) {
  const { result, bytes } = await counted(() => replayTranscript(request(source, options), kept));
  const whole = await replayTranscript(request(source, options));
  expect(result.events).toStrictEqual(whole.events);
  return { ...result, bytes };
}

describe("replaying a transcript that changed", () => {
  test("reads only what a large transcript gained", async () => {
    writeFileSync(path, jsonl(Array.from({ length: 6_000 }, (_, index) => claudeRecord(index, { text: "x".repeat(1_000) }))));
    const cold = await counted(() => replayTranscript(request(claude)));
    expect(cold.bytes).toBe(statSync(path).size);

    const gained = jsonl([claudeRecord(6_000), claudeRecord(6_001)]);
    appendFileSync(path, gained);
    const { events, bytes } = await continued(claude, cold.result.kept);
    expect(events).toHaveLength(2_000);
    expect(bytes).toBeLessThanOrEqual(Buffer.byteLength(gained) + 256);
  });

  // Every way a window can move or a file can change, against a whole read each time.
  const shapes: Array<[string, TranscriptSource, (index: number) => unknown, RequestOptions]> = [
    ["Claude", claude, claudeRecord, { lineLimit: 25 }],
    ["Claude, byte-bounded", claude, claudeRecord, { readBytes: 4_000 }],
    ["Claude child agent without timestamps", claude, (index) => claudeRecord(index, { timed: index % 2 === 0 }), { lineLimit: 25, subagent: true }],
    ["Claude, one kind", claude, claudeRecord, { lineLimit: 5, kinds: ["assistant"], kindQuota: 8 }],
    ["Codex", codex, codexRecord, { lineLimit: 18 }],
    ["Pi", pi, piRecord, { lineLimit: 25 }],
  ];
  for (const [name, source, record, options] of shapes) {
    test(`${name}: equals a whole read through appends, partial lines, truncation and replacement`, async () => {
      let seed = 7;
      const below = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % limit; };
      let index = 0;
      let unfinished = "";
      const next = (count: number) => jsonl(Array.from({ length: count }, () => record(index++)));
      writeFileSync(path, next(40));
      // From here on the session's model is known, so a line that names none always inherits the same one.
      await replayTranscript(request(source, options));
      let kept: KeptReplay | null = null;
      let resumed = 0;
      for (let step = 0; step < 220; step += 1) {
        const change = below(20);
        if (unfinished) {
          appendFileSync(path, unfinished);
          unfinished = "";
        } else if (change < 11) {
          appendFileSync(path, next(1 + below(5)));
        } else if (change < 14) {
          const line = next(1);
          const cut = 1 + below(line.length - 1);
          appendFileSync(path, line.slice(0, cut));
          unfinished = line.slice(cut);
        } else if (change === 14) {
          appendFileSync(path, `\n{"broken\n${next(1)}`);
        } else if (change === 15) {
          truncateSync(path, below(statSync(path).size) + 1);
          appendFileSync(path, "\n");
        } else if (change === 16) {
          writeFileSync(path, next(30 + below(60)));
        } else if (change === 17) {
          writeFileSync(`${path}.next`, next(30 + below(60)));
          renameSync(`${path}.next`, path);
        } else {
          const now = new Date(Date.now() + step);
          utimesSync(path, now, now);
        }
        const replay = await continued(source, kept, options);
        if (kept && replay.bytes < statSync(path).size / 4) resumed += 1;
        kept = replay.kept;
      }
      expect(resumed).toBeGreaterThan(20);
    });
  }

  test("a replacement that ends like the old file is still read whole", async () => {
    const shared = jsonl(Array.from({ length: 10 }, (_, index) => claudeRecord(index + 10)));
    writeFileSync(path, jsonl([claudeRecord(0, { text: "first" })]) + shared);
    const before = await replayTranscript(request(claude));
    writeFileSync(`${path}.next`, jsonl([claudeRecord(0, { text: "other" })]) + shared + jsonl([claudeRecord(20)]));
    renameSync(`${path}.next`, path);
    const { events } = await continued(claude, before.kept);
    expect(events[0]!.summary).toBe("other");
  });

  test("a Codex result loses its command label once the call leaves the window", async () => {
    writeFileSync(path, jsonl([0, 1, 2, 3].map(codexRecord)));
    const before = await replayTranscript(request(codex, { lineLimit: 4 }));
    expect(before.events.at(-1)!.summary).toContain("ls 0");
    appendFileSync(path, jsonl([codexRecord(5)]));
    const { events } = await continued(codex, before.kept, { lineLimit: 4 });
    expect(events[2]!.summary).not.toContain("ls 0");
  });

  test("a prompt takes the model of the reply before it, while that reply is in the window", async () => {
    const prompt = (index: number) => claudeRecord(index * 3);
    writeFileSync(path, jsonl([claudeRecord(2, { model: "claude-opus-5-5" }), prompt(1), claudeRecord(5, { model: "claude-sonnet-5-6" }), prompt(2)]));
    const before = await replayTranscript(request(claude, { lineLimit: 4 }));
    expect(before.events.map((event) => event.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-6"]);
    appendFileSync(path, jsonl([prompt(3)]));
    const { events } = await continued(claude, before.kept, { lineLimit: 4 });
    expect(events.map((event) => event.model)).toEqual(["claude-sonnet-5-6", "claude-sonnet-5-6", "claude-sonnet-5-6", "claude-sonnet-5-6"]);
  });
});

describe("following an append-only file", () => {
  function follower() {
    let point: FollowPoint | null = null;
    let restarts = 0;
    return () => {
      const lines: string[] = [];
      restarts = 0;
      point = visitAppendedLines(path, point, () => { restarts += 1; }, (line) => {
        lines.push(line);
        return line.endsWith(";");
      });
      return { lines, restarted: restarts > 0 };
    };
  }

  test("visits each new line once, and an unfinished one again when it ends", () => {
    const poll = follower();
    writeFileSync(path, "a;\nb;\n");
    expect(poll()).toEqual({ lines: ["a;", "b;"], restarted: true });
    expect(poll()).toEqual({ lines: [], restarted: false });
    appendFileSync(path, "\nc;\nd");
    expect(poll()).toEqual({ lines: ["c;", "d"], restarted: false });
    appendFileSync(path, "é;");
    // Complete as it stands, so its newline adds nothing.
    expect(poll()).toEqual({ lines: ["dé;"], restarted: false });
    appendFileSync(path, "\ne;\n");
    expect(poll()).toEqual({ lines: ["e;"], restarted: false });
  });

  test("starts over when the file was truncated, rewritten or swapped", () => {
    const tail = `${"t".repeat(400)};\n`;
    const poll = follower();
    writeFileSync(path, `one;\n${tail}`);
    poll();
    truncateSync(path, 5);
    expect(poll()).toEqual({ lines: ["one;"], restarted: true });
    writeFileSync(path, `rewritten;\n${tail}`);
    expect(poll().restarted).toBe(true);
    // The bytes before the resume point match; only the inode tells them apart.
    writeFileSync(`${path}.next`, `different;\n${tail}more;\n`);
    renameSync(`${path}.next`, path);
    expect(poll().lines[0]).toBe("different;");
  });

  test("a head read stops at the line it wanted and joins lines longer than a read", () => {
    const long = "é".repeat(30_000);
    writeFileSync(path, `${long}\nsecond\nthird`);
    const seen: string[] = [];
    visitHeadLines(path, 512 * 1024, (line) => { seen.push(line); return line === "second"; });
    expect(seen).toEqual([long, "second"]);
  });

  test("a walk finds recent matches through linked folders, or skips links when told to", () => {
    mkdirSync(join(root, "store", "deep"), { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    for (const name of ["store/deep/a.jsonl", "store/deep/old.jsonl", "store/deep/notes.txt", "elsewhere/b.jsonl"]) writeFileSync(join(root, name), "{}\n");
    utimesSync(join(root, "store/deep/old.jsonl"), new Date(1_000), new Date(1_000));
    symlinkSync(join(root, "elsewhere"), join(root, "store", "linked"));
    symlinkSync(join(root, "missing"), join(root, "store", "dangling.jsonl"));
    const walk = (followLinks: boolean) => walkRecentFiles(join(root, "store"), Date.now() - 60_000, (name) => name.endsWith(".jsonl"), { followLinks })
      .map((file) => file.path.slice(root.length + 1)).sort();
    expect(walk(true)).toEqual(["store/deep/a.jsonl", "store/linked/b.jsonl"]);
    expect(walk(false)).toEqual(["store/deep/a.jsonl"]);
  });
});

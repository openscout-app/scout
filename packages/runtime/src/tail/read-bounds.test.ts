import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "./claude-source.js";
import { __testing, readTailSessionUsage } from "./service.js";
import { readLineTranscriptUsage, resetSessionUsageForTest, retainedCarryBytes } from "./session-usage.js";
import type { DiscoveredTranscript } from "./types.js";

function transcript(transcriptPath: string, sessionId: string, size = 0): DiscoveredTranscript {
  return {
    transcriptPath, sessionId, size, source: "claude", cwd: "/", project: "test",
    harness: "unattributed", mtimeMs: 1,
  };
}

const generatedAt = Date.now();
function install(transcripts: DiscoveredTranscript[]) {
  __testing.installDiscovery({
    generatedAt, transcripts, processes: [],
    totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: transcripts.length },
  });
}

afterEach(() => {
  __testing.resetDiscovery();
  resetSessionUsageForTest();
});

test("usage resolves 50 misses in one pass, reuses aliases and invalidates even at equal timestamps", async () => {
  let visits = 0;
  const rows = Array.from({ length: 10_000 }, (_, i) => ({
    ...transcript(`/logs/file-${i}.jsonl`, ""),
    get sessionId() { visits++; return `id-${i}`; },
  }));
  install(rows);
  const refs = Array.from({ length: 50 }, (_, i) => `missing-${i}.jsonl`);
  expect((await readTailSessionUsage(refs)).missing).toEqual(refs);
  expect(visits).toBe(rows.length);
  await readTailSessionUsage(refs);
  expect(visits).toBe(rows.length);

  const first = transcript("/logs/shared.jsonl", "first");
  const second = transcript("/logs/second.jsonl", "shared");
  // A whole-file source needs no file access for usage.
  first.source = second.source = "opencode";
  install([first, second, ...rows]);
  expect((await readTailSessionUsage(["shared"])).sessions[0]?.sessionId).toBe("first");
  expect(visits).toBe(rows.length);
  const result = await readTailSessionUsage([" shared ", "/shared.jsonl", "second", "missing", "missing.jsonl"]);
  expect(result.sessions.map(row => row.sessionId)).toEqual(["first", "shared"]);
  expect(result.missing).toEqual(["missing"]);
  expect(visits).toBe(2 * rows.length);
  install([transcript("x", "x".repeat(2 ** 21)), second, first]);
  expect((await readTailSessionUsage(["shared", "absent"])).sessions[0]?.sessionId).toBe("shared");
});

test("256 unfinished files stay within the carry budget and resume or rescan without losing usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tail-bounds-"));
  try {
    const prefix = '{"padding":"' + "x".repeat(512 * 1024);
    const suffix = '","message":{"role":"assistant","id":"a","usage":{"input_tokens":17}}}\n';
    const files = Array.from({ length: 256 }, (_, i) => {
      const path = join(dir, String(i));
      writeFileSync(path, prefix);
      return transcript(path, String(i), prefix.length);
    });
    const cap = 16 * 1024 * 1024;
    await Promise.all(files.map(async file => {
      const usage = await readLineTranscriptUsage(ClaudeSource, file);
      expect(usage.scannedBytes).toBe(prefix.length);
      expect(retainedCarryBytes()).toBeLessThanOrEqual(cap);
    }));
    expect(retainedCarryBytes()).toBeGreaterThan(0);
    expect(retainedCarryBytes()).toBeLessThanOrEqual(cap);
    const reads = await Promise.all(files.map(async file => {
      appendFileSync(file.transcriptPath, suffix);
      const updated = { ...file, size: prefix.length + suffix.length, mtimeMs: 2 };
      const [usage, shared] = await Promise.all([
        readLineTranscriptUsage(ClaudeSource, updated), readLineTranscriptUsage(ClaudeSource, updated),
      ]);
      expect(shared).toEqual(usage);
      expect(usage.tokens?.input).toBe(17);
      expect(usage.complete).toBe(true);
      return usage.lastReadBytes;
    }));
    expect(reads).toContain(suffix.length);
    expect(reads).toContain(prefix.length + suffix.length);
    expect(retainedCarryBytes()).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("rotating maximum carries leave a resumable slice and preserve a split UTF-8 model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tail-rotation-"));
  try {
    const start = '{"message":{"role":"assistant","model":"';
    const slice = 4 * 1024 * 1024;
    const line = " ".repeat(slice - start.length - 1) + start + '🌙"}}\n';
    const files = Array.from({ length: 6 }, (_, i) => {
      const path = join(dir, String(i));
      writeFileSync(path, line);
      return transcript(path, String(i), Buffer.byteLength(line));
    });
    const round = () => Promise.all(files.map(file => readLineTranscriptUsage(ClaudeSource, file, slice)));
    const first = await round();
    expect(first.every(row => !row.complete && row.lastReadBytes === slice)).toBe(true);
    const second = await round();
    const resumed = second.filter(row => row.complete);
    expect(resumed.length).toBeGreaterThan(0);
    for (const row of resumed) {
      expect(row.model).toBe("🌙");
      expect(row.lastReadBytes).toBe(row.size - slice);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

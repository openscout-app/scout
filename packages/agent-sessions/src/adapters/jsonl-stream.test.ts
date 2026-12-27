import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BoundedFileCache,
  extractJsonStringProperty,
  hasUnescapedToken,
  scanJsonHeaderFields,
  streamJsonlLines,
  streamJsonlLineSteps,
} from "./jsonl-stream.ts";

const tempPaths = new Set<string>();

afterEach(() => {
  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openscout-jsonl-stream-"));
  tempPaths.add(dir);
  return dir;
}

describe("streamJsonlLines", () => {
  test("streams lines across chunk boundaries, handles CRLF, and preserves final line without newline", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "sample.jsonl");
    const longLine = JSON.stringify({ id: "middle", pad: "x".repeat(9000) });
    const content = [
      JSON.stringify({ id: "first" }),
      "",
      "   \t  ",
      longLine,
      JSON.stringify({ id: "last" }),
    ].join("\r\n");
    writeFileSync(filePath, content, "utf8");

    const seen: string[] = [];
    const ok = streamJsonlLines(
      filePath,
      {
        onLine(line) {
          seen.push(line.toString("utf8"));
        },
      },
      { chunkBytes: 4096, maxLineBytes: 16384 },
    );

    const stepped: string[] = [];
    const steps = streamJsonlLineSteps(filePath, {
      onLine(line) { stepped.push(line.toString("utf8")); },
    }, { chunkBytes: 4096, maxLineBytes: 16384 });
    expect(steps.next().done).toBe(false);
    expect(stepped).toEqual(seen.slice(0, 1));
    expect(steps.next().done).toBe(false);
    expect(steps.next().done).toBe(false);
    expect(steps.next()).toEqual({ done: true, value: ok });
    expect(stepped).toEqual(seen);

    expect(ok).toBe(true);
    expect(seen).toEqual([
      JSON.stringify({ id: "first" }),
      longLine,
      JSON.stringify({ id: "last" }),
    ]);
  });

  test("routes lines exceeding maxLineBytes to onOversizedLine with bounded prefix and tail", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "oversized.jsonl");
    const hugeLine = JSON.stringify({
      type: "user",
      cwd: "/repo/work",
      payload: "A".repeat(20_000),
      timestamp: "2026-12-14T10:00:00.000Z",
    });
    const afterLine = JSON.stringify({ type: "assistant", text: "done" });
    writeFileSync(filePath, `${hugeLine}\n${afterLine}\n`, "utf8");

    const normalLines: string[] = [];
    const oversized: Array<{ prefixLen: number; tailLen: number; totalBytes: number; prefix: string; tail: string }> = [];

    streamJsonlLines(
      filePath,
      {
        onLine(line) {
          normalLines.push(line.toString("utf8"));
        },
        onOversizedLine(prefix, tail, totalBytes) {
          oversized.push({
            prefixLen: prefix.length,
            tailLen: tail.length,
            totalBytes,
            prefix: prefix.toString("utf8"),
            tail: tail.toString("utf8"),
          });
        },
      },
      {
        chunkBytes: 4096,
        maxLineBytes: 8192,
        oversizedPrefixBytes: 512,
        oversizedTailBytes: 256,
      },
    );

    expect(normalLines).toEqual([afterLine]);
    expect(oversized).toHaveLength(1);
    expect(oversized[0]!.prefixLen).toBeLessThanOrEqual(512);
    expect(oversized[0]!.tailLen).toBeLessThanOrEqual(256);
    expect(oversized[0]!.totalBytes).toBe(Buffer.byteLength(hugeLine, "utf8"));
    expect(oversized[0]!.prefix).toContain('"/repo/work"');
    expect(oversized[0]!.tail).toContain('"2026-12-14T10:00:00.000Z"}');
  });

  test("stops reading immediately when callback returns false", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "early-stop.jsonl");
    const lines = Array.from({ length: 50 }, (_, index) => JSON.stringify({ index }));
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    const visited: number[] = [];
    streamJsonlLines(filePath, {
      onLine(line) {
        const parsed = JSON.parse(line.toString("utf8")) as { index: number };
        visited.push(parsed.index);
        if (parsed.index === 2) return false;
      },
    });

    expect(visited).toEqual([0, 1, 2]);
  });
});

describe("BoundedFileCache", () => {
  test("evicts least-recently-used entries and invalidates on mtime or size change", () => {
    const cache = new BoundedFileCache<string>(2);
    const sigA = { mtimeMs: 100, size: 50, ino: 1 };
    const sigB = { mtimeMs: 200, size: 60, ino: 2 };
    const sigC = { mtimeMs: 300, size: 70, ino: 3 };

    cache.set("/a", sigA, "A");
    cache.set("/b", sigB, "B");
    // Touch /a so /b becomes least-recently used
    expect(cache.get("/a", sigA)).toBe("A");

    cache.set("/c", sigC, "C");
    expect(cache.size).toBe(2);
    expect(cache.get("/b", sigB)).toBeUndefined();
    expect(cache.get("/a", sigA)).toBe("A");
    expect(cache.get("/c", sigC)).toBe("C");

    // Invalidation on mtime or size change
    expect(cache.get("/a", { ...sigA, mtimeMs: 101 })).toBeUndefined();
    expect(cache.get("/c", { ...sigC, size: 71 })).toBeUndefined();
  });
});

describe("JSON buffer header helpers", () => {
  test("scanJsonHeaderFields extracts top-level and payload fields without confusing nested keys", () => {
    const line = Buffer.from(JSON.stringify({
      timestamp: "2026-12-14T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "spawn_agent",
        arguments: JSON.stringify({ type: "nested_type", name: "nested_name" }),
      },
    }));

    expect(scanJsonHeaderFields(line, { wantPayload: true, wantTimestamp: true })).toEqual({
      timestamp: "2026-12-14T00:00:00.000Z",
      type: "response_item",
      payloadType: "function_call",
      payloadName: "spawn_agent",
    });
  });

  test("hasUnescapedToken ignores backslash-escaped tokens inside JSON strings", () => {
    const escapedOnly = Buffer.from(JSON.stringify({
      type: "user",
      content: 'line contained "type":"assistant" as literal text',
    }));
    const unescaped = Buffer.from(JSON.stringify({
      type: "assistant",
      content: "hello",
    }));

    const token = Buffer.from('"type":"assistant"');
    expect(hasUnescapedToken(escapedOnly, token)).toBe(false);
    expect(hasUnescapedToken(unescaped, token)).toBe(true);
  });

  test("extractJsonStringProperty reads unescaped JSON string values", () => {
    const buf = Buffer.from('{"nested":"\\"timestamp\\":\\"wrong\\"","timestamp":"2026-12-14T12:34:56.000Z"}');
    expect(extractJsonStringProperty(buf, Buffer.from('"timestamp"'))).toBe("2026-12-14T12:34:56.000Z");
  });
});

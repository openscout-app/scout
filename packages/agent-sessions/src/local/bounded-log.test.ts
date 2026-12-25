import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test } from "bun:test";
import { existsSync, symlinkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AGENT_LOG_MAX_BYTES, appendBoundedLog, boundedLogPipeCommand } from "./bounded-log.js";
const roots: string[] = [];
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() { const root = mkdtempSync(join(tmpdir(), "scout-bounded-log-")); roots.push(root); return join(root, "stdout.log"); }
test("rotates at the byte ceiling and retains exactly one old file", async () => {
  const path = fixture();
  await appendBoundedLog(path, "abcdefghij", 10);
  await appendBoundedLog(path, "klmnopqrstuv", 10);
  expect(readFileSync(`${path}.1`, "utf8")).toBe("klmnopqrst");
  expect(readFileSync(path, "utf8")).toBe("uv");
});
test("bounds oversized existing logs, large UTF-8 writes, and concurrent callbacks", async () => {
  const path = fixture();
  writeFileSync(path, "old".repeat(1000));
  writeFileSync(`${path}.1`, "older".repeat(1000));
  await Promise.all(Array.from({ length: 12 }, () => appendBoundedLog(path, "🙂".repeat(25), 100)));
  expect(statSync(path).size).toBe(100);
  expect(statSync(`${path}.1`).size).toBe(100);
  expect(readFileSync(path, "utf8")).toBe("🙂".repeat(25));
});

test("tmux pipe runs under Bun and Node ESM with shell metacharacters in its paths", () => {
  const path = fixture() + " ' $dollar `uname`";
  const bun = spawnSync("/bin/sh", ["-c", boundedLogPipeCommand(path)], { input: "bounded log output" });
  expect(bun.status).toBe(0); expect(readFileSync(path, "utf8")).toBe("bounded log output");
  const node = spawnSync("/bin/sh", ["-c", boundedLogPipeCommand(path, "node")], {
    input: " node output", env: { ...process.env, NODE_OPTIONS: "--no-experimental-detect-module" },
  });
  expect(node.status).toBe(0); expect(readFileSync(path, "utf8")).toBe("bounded log output node output");
});


test("tmux log pipe remains self-contained when bundled into a server entry", async () => {
  const path = fixture();
  const entry = fixture() + ".ts";
  writeFileSync(entry, `export { boundedLogPipeCommand } from ${JSON.stringify(fileURLToPath(import.meta.resolve("./bounded-log.ts")))};`);
  const build = await Bun.build({ entrypoints: [entry], target: "bun", minify: true });
  expect(build.success).toBe(true);
  const output = fixture() + ".mjs";
  writeFileSync(output, await build.outputs[0]!.text());
  const bundled = await import(pathToFileURL(output).href);
  const piped = spawnSync("/bin/sh", ["-c", bundled.boundedLogPipeCommand(path)], { input: "bundled output" });
  expect(piped.stderr.toString()).toBe(""); expect(piped.status).toBe(0);
  expect(readFileSync(path, "utf8")).toBe("bundled output");
});

test("tmux prefers an executable scoutd and falls back for unavailable binaries", () => {
  const path = fixture();
  const scoutdPath = fixture();
  const fallback = boundedLogPipeCommand(path);
  expect(fallback).toContain("--input-type=module --eval");
  expect(boundedLogPipeCommand(path, { scoutdPath })).toBe(fallback);
  writeFileSync(scoutdPath, "not executable", { mode: 0o600 });
  expect(boundedLogPipeCommand(path, { scoutdPath })).toBe(fallback);
  expect(boundedLogPipeCommand(path, { scoutdPath: process.execPath }))
    .toBe(`'${process.execPath}' pipe-log --max-bytes ${AGENT_LOG_MAX_BYTES} '${path}'`);
});

const releaseScoutd = join(import.meta.dir, "../../../../target/release/scoutd");
test.skipIf(!existsSync(releaseScoutd))("native tmux pipe rotates raw bytes through quoted paths", () => {
  const scoutdPath = fixture() + " ' scoutd";
  symlinkSync(releaseScoutd, scoutdPath);
  const path = join(fixture(), "stdout ' $log");
  const input = Buffer.alloc(AGENT_LOG_MAX_BYTES + 2, 0xff);
  input[input.length - 1] = 0;
  const result = spawnSync("/bin/sh", ["-c", boundedLogPipeCommand(path, { scoutdPath })], { input });
  expect(result.stderr.toString()).toBe("");
  expect(result.status).toBe(0);
  expect(statSync(path + ".1").size).toBe(AGENT_LOG_MAX_BYTES);
  expect(readFileSync(path)).toEqual(Buffer.from([0xff, 0]));
});

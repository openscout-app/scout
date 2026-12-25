import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeRadarReader } from "./claude-radar.js";

const sessionId = "4cc36bba-a893-461f-a5b1-79c1f6b7e088";
const NAMES = ["CLAUDE_CONFIG_DIR", "OPENSCOUT_CLAUDE_BIN", "OPENSCOUT_CLAUDE_CHANNEL_DIR"] as const;
let root: string, before: (string | undefined)[], now: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claude-radar-"));
  before = NAMES.map((name) => process.env[name]);
  process.env.CLAUDE_CONFIG_DIR = root;
  process.env.OPENSCOUT_CLAUDE_BIN = join(root, "claude");
  process.env.OPENSCOUT_CLAUDE_CHANNEL_DIR = join(root, "cc");
  for (const dir of ["sessions", "jobs/abcdef01", "projects/-start"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "claude"), `#!/bin/sh\necho run >> "${root}/runs"\ncat "${root}/agents.json"\n`, { mode: 0o755 });
  writeFileSync(join(root, "runs"), "");
  writeFileSync(join(root, "jobs", "abcdef01", "state.json"), JSON.stringify({ sessionId, originCwd: "/start" }));
  writeFileSync(join(root, "projects", "-start", `${sessionId}.jsonl`), JSON.stringify({ sessionId, type: "system", subtype: "turn_duration" }) + "\n");
  now = Date.now();
  record("idle", now - 60_000);
  job("done", "idle");
});
afterEach(() => {
  setSystemTime();
  NAMES.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  rmSync(root, { recursive: true, force: true });
});

const record = (status: string, statusUpdatedAt: number) => writeFileSync(join(root, "sessions", "7045.json"),
  JSON.stringify({ pid: 7045, sessionId, cwd: "/start", kind: "bg", jobId: "abcdef01", status, statusUpdatedAt, startedAt: now - 120_000 }));
const job = (state: string, status: string) => writeFileSync(join(root, "agents.json"),
  JSON.stringify([{ id: "abcdef01", sessionId, pid: 7045, cwd: "/start", kind: "background", state, status }]));
const runs = () => readFileSync(join(root, "runs"), "utf8").split("\n").length - 1;

test.skipIf(!Bun.which("tmux"))("radar reads share one agent listing until a background job moves", async () => {
  for (let i = 0; i < 4; i += 1) {
    expect(await claudeRadarReader()(sessionId)).toEqual({ via: "claude-attach", state: "idle" });
  }
  expect(runs()).toBe(1);

  // The record is read every time, so a busy job shows at once and needs no listing.
  record("busy", now + 1_000);
  expect(await claudeRadarReader()(sessionId)).toEqual({ via: "claude-attach", state: "busy" });
  expect(runs()).toBe(1);

  // Idle again after the listing was taken: its view of the job is out of date.
  setSystemTime(now + 3_000);
  record("idle", now + 2_000);
  job("blocked", "waiting");
  expect(await claudeRadarReader()(sessionId)).toEqual({ via: "claude-attach", state: "blocked" });
  expect(runs()).toBe(2);
  expect(await claudeRadarReader()(sessionId)).toEqual({ via: "claude-attach", state: "blocked" });
  expect(runs()).toBe(2);
});

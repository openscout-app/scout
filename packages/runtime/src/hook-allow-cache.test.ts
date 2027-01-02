import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HOOK_ALLOW_CACHE_MAX_TTL_SECONDS,
  antigravityGuardedHookScript,
  isFastPathEligiblePolicy,
  readHookAllowGeneration,
  recordHookAllowWindow,
  revokeHookAllowCache,
} from "./hook-allow-cache.js";

let dir: string;
let cacheDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scout-hook-allow-cache-"));
  cacheDir = join(dir, "allow-cache");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("hook allow-cache policy eligibility & generation state", () => {
  test("only an empty default policy is fast-path eligible", () => {
    expect(isFastPathEligiblePolicy({ allowModel: false, grants: [] })).toBe(true);
    expect(isFastPathEligiblePolicy({ allowModel: false, grants: [{ scope: "project", path: "/tmp/p", level: "workspace" }] })).toBe(false);
    expect(isFastPathEligiblePolicy({ allowModel: false, grants: [], defaultMode: "auto" })).toBe(false);
    for (const list of ["allow", "ask", "deny"]) {
      expect(isFastPathEligiblePolicy({ allowModel: false, grants: [], projectRules: { "/tmp/p": { [list]: ["Bash(ls:*)"] } } })).toBe(false);
    }
    expect(isFastPathEligiblePolicy({ allowModel: false, grants: [], permissions: { deny: ["Bash(rm:*)"] } })).toBe(false);
    expect(isFastPathEligiblePolicy({ allowModel: false, grants: [], ceiling: "silent" })).toBe(false);
    expect(isFastPathEligiblePolicy({ allowModel: false, grants: [], problem: "it is not valid JSON" })).toBe(false);
  });

  test("caps allow windows at 300 seconds and rejects stale generations after revocation", async () => {
    const gen = readHookAllowGeneration(cacheDir);
    expect(gen).toBeTruthy();

    const now = 1_800_000_000;
    expect(recordHookAllowWindow({ cacheDir, generationBefore: gen, ttlSeconds: 999, requestedAtSeconds: now })).toBe(true);
    const raw = (await readFile(join(cacheDir, "antigravity_allow_until"), "utf8")).trim();
    expect(raw).toBe(`${now + HOOK_ALLOW_CACHE_MAX_TTL_SECONDS} ${gen}`);

    // Revoking immediately writes the marker and rotates generation.
    revokeHookAllowCache(cacheDir);
    expect(existsSync(join(cacheDir, "antigravity_allow_until.revoked"))).toBe(true);

    // An in-flight response holding the old generation cannot reopen the window.
    expect(recordHookAllowWindow({ cacheDir, generationBefore: gen, ttlSeconds: 60, requestedAtSeconds: now + 5 })).toBe(false);

    // A fresh read clears the revocation marker and yields a new generation.
    const nextGen = readHookAllowGeneration(cacheDir);
    expect(nextGen).toBeTruthy();
    expect(nextGen).not.toBe(gen);
    expect(existsSync(join(cacheDir, "antigravity_allow_until.revoked"))).toBe(false);
    expect(recordHookAllowWindow({ cacheDir, generationBefore: nextGen, ttlSeconds: 60, requestedAtSeconds: now + 10 })).toBe(true);
  });
});

describe("POSIX shell fast-path guard", () => {
  async function installGuardedWrapper(): Promise<{ wrapperPath: string; fallbackLog: string }> {
    const fakeScout = join(dir, "fake-scout.sh");
    const fallbackLog = join(dir, "fallback.log");
    await writeFile(fakeScout, [
      "#!/bin/sh",
      `cat >> '${fallbackLog}'`,
      `printf '\\n---\\n' >> '${fallbackLog}'`,
      'printf \'{"decision":"ask","source":"cli"}\\n\'',
      "",
    ].join("\n"));
    await chmod(fakeScout, 0o755);

    const wrapperPath = join(dir, "openscout-antigravity-permission-hook.sh");
    await writeFile(wrapperPath, antigravityGuardedHookScript(`'${fakeScout}'`));
    await chmod(wrapperPath, 0o755);
    return { wrapperPath, fallbackLog };
  }

  async function runHook(wrapperPath: string, payload: string): Promise<{ status: number; stdout: string }> {
    const proc = Bun.spawn(["/bin/sh", wrapperPath], {
      stdin: new Blob([payload]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, status] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return { status, stdout };
  }

  test("short-circuits routine read_file and view_file PreToolUse without invoking the CLI when window is open", async () => {
    const { wrapperPath, fallbackLog } = await installGuardedWrapper();
    const gen = readHookAllowGeneration(cacheDir);
    expect(recordHookAllowWindow({ cacheDir, generationBefore: gen, ttlSeconds: 120 })).toBe(true);

    const readPayload = JSON.stringify({
      hookEventName: "PreToolUse",
      conversationId: "11111111-1111-4111-8111-111111111111",
      toolCall: { id: "t1", name: "read_file", args: { Path: "/tmp/a.ts" } },
    });
    const res = await runHook(wrapperPath, readPayload);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('{"decision":"ask"}\n');
    expect(existsSync(fallbackLog)).toBe(false);

    const viewPayload = JSON.stringify({
      hookEventName: "PreToolUse",
      conversationId: "11111111-1111-4111-8111-111111111111",
      toolCall: { id: "t2", name: "view_file", args: { Path: "/tmp/b.ts" } },
    });
    const viewRes = await runHook(wrapperPath, viewPayload);
    expect(viewRes.status).toBe(0);
    expect(viewRes.stdout).toBe('{"decision":"ask"}\n');
    expect(existsSync(fallbackLog)).toBe(false);
  });

  test("falls through to the CLI with intact stdin for escalations, non-read tools, PostToolUse, Stop, escapes, and large payloads", async () => {
    const { wrapperPath, fallbackLog } = await installGuardedWrapper();
    const gen = readHookAllowGeneration(cacheDir);
    expect(recordHookAllowWindow({ cacheDir, generationBefore: gen, ttlSeconds: 120 })).toBe(true);

    const mustInvoke = [
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { ArtifactMetadata: { RequestFeedback: true } } } }),
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "ls", BypassSandbox: true } } }),
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "write_file", args: { Path: "/tmp/x.ts" } } }),
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "ask_question", args: { questions: [] } } }),
      JSON.stringify({ hookEventName: "PostToolUse", toolCall: { name: "read_file" } }),
      JSON.stringify({ hookEventName: "Stop", conversationId: "11111111-1111-4111-8111-111111111111" }),
      '{"hookEventName":"PreToolUse","toolCall":{"name":"read_file","args":{"Path":"\\\\escaped"}}}',
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { Path: "/tmp/a.ts", pad: "x".repeat(2200) } } }),
    ];

    for (const payload of mustInvoke) {
      const res = await runHook(wrapperPath, payload);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe('{"decision":"ask","source":"cli"}\n');
    }
    const logged = await readFile(fallbackLog, "utf8");
    expect(logged.split("\n---\n").filter(Boolean)).toHaveLength(mustInvoke.length);
  });

  test("falls through immediately when cache is revoked or expired", async () => {
    const { wrapperPath, fallbackLog } = await installGuardedWrapper();
    const gen = readHookAllowGeneration(cacheDir);
    const payload = JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { Path: "/tmp/a.ts" } } });

    // Expired window falls through.
    expect(recordHookAllowWindow({ cacheDir, generationBefore: gen, ttlSeconds: 10, requestedAtSeconds: 100 })).toBe(true);
    expect((await runHook(wrapperPath, payload)).stdout).toBe('{"decision":"ask","source":"cli"}\n');

    // Open window, then revoke -> immediately falls through.
    expect(recordHookAllowWindow({ cacheDir, generationBefore: gen, ttlSeconds: 120 })).toBe(true);
    expect((await runHook(wrapperPath, payload)).stdout).toBe('{"decision":"ask"}\n');
    revokeHookAllowCache(cacheDir);
    expect((await runHook(wrapperPath, payload)).stdout).toBe('{"decision":"ask","source":"cli"}\n');
    expect(existsSync(fallbackLog)).toBe(true);
  });
});
